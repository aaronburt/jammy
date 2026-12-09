// Reading a live reply from the Jammy server and turning its events into text, thinking and tools.
import { approvalKey } from "./approvals.js";
import { EFFORT } from "./config.js";
import { renderHistory } from "./history.js";
import { prettyArgs } from "./markdown.js";
import { normalizeOutputs } from "./outputs.js";
import { updateLive } from "./render.js";
import { settings } from "./state.js";
import { esc } from "./util.js";
import { state } from "./state.js";

function chatRequest(messages, signal, mood) {
  const effort = EFFORT[mood] || "low";
  return {
    method: "POST", signal,
    headers: { "Content-Type": "application/json", "Accept": "text/event-stream" },
    body: JSON.stringify({ model: settings.model || "hermes-agent", messages, stream: true, reasoning_effort: effort, model_options: { reasoning_effort: effort } }),
  };
}

const replyHttp = (status, message = "") => Object.assign(new Error(message), { kind: "http", status });
const jammyHttp = (status) => new Error("Jammy's reply service returned HTTP " + status + ".");
const replyMissing = () => Object.assign(new Error("Jammy no longer has this live reply."), { kind: "reply-missing" });

export async function replayReply(m, messages, info, push, toolCalls, sink) {
  const path = "/api/reply";
  const headers = { "X-Jammy-Reply": m.reply };
  let connection, offset = 0, delay = 500, missing = 0, cancelled = false;
  let status, sse, payload = "";
  const parse = sseReader(push, toolCalls, sink);
  const wake = info.wake = () => connection?.abort();
  const foreground = () => { if (!document.hidden) wake(); };
  const restored = (e) => { if (e.persisted) wake(); };
  document.addEventListener("visibilitychange", foreground);
  addEventListener("online", wake);
  addEventListener("pageshow", restored);
  try {
    if (messages) {
      const start = new AbortController();
      const timer = setTimeout(() => start.abort(), 30000);
      const init = chatRequest(messages, start.signal, info.mood);
      Object.assign(init.headers, headers);
      if (info.permissionsMode === "turbo") init.headers["X-Jammy-Permissions"] = "turbo";
      if (sink.sid && !state.sidOff) init.headers["X-Hermes-Session-Id"] = sink.sid;
      let response;
      try { response = await fetch(path, init).catch(() => null); }
      finally { clearTimeout(timer); }
      if (response && !response.ok && response.status < 500) throw jammyHttp(response.status);
    }
    for (;;) {
      connection = new AbortController();
      let timer, reader;
      const heartbeat = () => {
        clearTimeout(timer);
        timer = setTimeout(wake, 30000);
      };
      const request = (url, method) => {
        heartbeat();
        return fetch(url, { method, headers, signal: connection.signal }).catch(() => null);
      };
      try {
        let check = true;
        if ((info.userStop || info.steer) && !cancelled) {
          const stopped = await request(path, "DELETE");
          if (stopped?.ok) cancelled = true;
          else if (stopped && stopped.status !== 404 && stopped.status < 500) throw jammyHttp(stopped.status);
          check = cancelled || stopped?.status === 404;
        }
        const res = check && await request(path + "?offset=" + offset, "GET");
        if (res?.status === 404) {
          if (offset || ++missing >= 4) throw replyMissing();
        } else if (res?.ok && (info.userStop || info.steer) && !cancelled) {
          res.body?.cancel().catch(() => {});
        } else if (res?.ok) {
          if (!res.headers.get("content-type")?.includes("text/event-stream") || !res.body) throw replyMissing();
          missing = 0;
          reader = res.body.getReader();
          const decode = new TextDecoder();
          let buffer = "";
          for (;;) {
            const { value, done } = await reader.read().catch(() => ({ done: true }));
            if (done) break;
            heartbeat();
            buffer += decode.decode(value, { stream: true });
            let end;
            while ((end = buffer.indexOf("\n")) !== -1) {
              const row = buffer.slice(0, end);
              buffer = buffer.slice(end + 1);
              if (!row.startsWith("data: ")) continue;
              const event = JSON.parse(row.slice(6));
              offset++;
              delay = 500;
              if (event.type === "start") {
                ({ status, sse } = event);
                if (status >= 200 && status < 300) {
                  m.content = ""; m.tt = []; delete m.reasoning; delete m.tk; delete m.full;
                  sink.kept = event.kept;
                  if (event.rejected) state.sidOff = true;
                }
              } else if (event.type === "approval" || event.type === "approval_resolved") {
                const wasWaiting = info.approvals.size > 0;
                const key = approvalKey(event);
                if (event.type === "approval") info.approvals.set(key, event);
                else info.approvals.delete(key);
                if (wasWaiting !== (info.approvals.size > 0)) renderHistory();
                if (state.activeId === info.convId) updateLive(m);
              } else if (event.type === "data") {
                sink.now = m.t + event.ms;
                if (status < 200 || status >= 300) payload = (payload + event.text).slice(0, 400);
                else if (sse) parse(event.text);
                else payload += event.text;
              } else {
                sink.ms = event.ms;
                sink.now = m.t + event.ms;
                if (event.type === "stopped") {
                  if (sse && status >= 200 && status < 300) parse("", true);
                  m.stopped = true;
                } else if (status && (status < 200 || status >= 300)) throw replyHttp(status, payload);
                else if (event.type === "error") throw new Error(event.message);
                else if (sse) parse("", true);
                else readCompletion(JSON.parse(payload), push, sink);
                m.outputs = normalizeOutputs(event.outputs);
                return;
              }
            }
          }
        } else if (res && res.status < 500) throw jammyHttp(res.status);
      } finally {
        clearTimeout(timer);
        reader?.cancel().catch(() => {});
      }
      if (connection.signal.aborted && (info.userStop || info.steer) && !cancelled) continue;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 3000);
    }
  } finally {
    document.removeEventListener("visibilitychange", foreground);
    removeEventListener("online", wake);
    removeEventListener("pageshow", restored);
  }
}

function readCompletion(json, push, sink) {
  const msg = json.choices?.[0]?.message || {}, reasoning = msg.reasoning_content || msg.reasoning;
  if (typeof reasoning === "string" && reasoning) sink.think(reasoning);
  push(msg.content || "");
}

function sseReader(push, toolCalls, sink) {
  let buffer = "", finished = false;
  return (text, flush) => {
    if (finished) return true;
    buffer += text;
    let gap;
    while ((gap = /\r?\n\r?\n/.exec(buffer))) {
      const block = buffer.slice(0, gap.index);
      buffer = buffer.slice(gap.index + gap[0].length);
      if (handleEvent(block, push, toolCalls, sink) === "done") return (finished = true);
    }
    if (flush && buffer.trim()) handleEvent(buffer, push, toolCalls, sink);
    return false;
  };
}

function handleEvent(block, push, toolCalls, sink) {
  let event = "message"; const data = [];
  block.split(/\r?\n/).forEach((l) => { if (l.startsWith(":")) return; if (l.startsWith("event:")) event = l.slice(6).trim(); else if (l.startsWith("data:")) data.push(l.slice(5).replace(/^ /, "")); });
  const payload = data.join("\n"); if (!payload) return;
  if (payload.trim() === "[DONE]") return "done";
  let j; try { j = JSON.parse(payload); } catch { if (/tool/i.test(event)) push("\n`🔧 " + payload + "`\n"); return; }
  if (/tool/i.test(event)) {
    const name = j.tool || j.name || j.tool_name || "tool"; const detail = j.label || j.preview || j.message || j.args || "";
    sink.full(JSON.stringify(j, null, 2));
    push(`\n\`${j.emoji || "🔧"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}\`\n`); return;
  }
  if (j.error) throw Object.assign(new Error(j.error.message || JSON.stringify(j.error)), { kind: "server" });
  const ch = j.choices && j.choices[0]; if (!ch) return;
  const delta = ch.delta || ch.message || {};
  const rs = delta.reasoning_content || delta.reasoning || delta.thinking;
  if (typeof rs === "string" && rs) sink.think(rs);
  if (delta.content) push(delta.content);
  (delta.tool_calls || []).forEach((tc) => {
    const k = tc.index ?? tc.id ?? 0; const slot = toolCalls[k] || (toolCalls[k] = { name: "", args: "", shown: false });
    if (tc.function?.name) slot.name += tc.function.name;
    if (tc.function?.arguments) slot.args += tc.function.arguments;
  });
  if (ch.finish_reason) Object.values(toolCalls).forEach((s) => { if (!s.shown && s.name) { s.shown = true; sink.full(prettyArgs(s.args)); push(`\n\`🔧 ${s.name}: ${s.args.slice(0, 160).replace(/`/g, "'")}\`\n`); } });
}

export function explainError(err) {
  if (err.kind === "http") {
    if (err.status === 401 || err.status === 403) return `<b>Hermes rejected the key (${err.status}).</b> Check <code>HERMES_API_KEY</code> in the Jammy server's <code>.env</code>.`;
    if (err.status === 404) return `<b>Hermes returned 404.</b> Check <code>HERMES_URL</code> in the Jammy server's <code>.env</code>.`;
    return `<b>Hermes returned ${err.status}.</b> ${esc(err.message || "")}`;
  }
  if (err.kind === "network") return `<b>I can't reach the Jammy server.</b> Check that it is running and that this device is online.`;
  return `<b>Something went wrong.</b> ${esc(err.message || String(err))}`;
}
