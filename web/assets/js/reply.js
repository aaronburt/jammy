// Running a reply: queued and steering messages, building the request, and the reply's lifecycle.
import { deleteHermesHistory } from "./chats.js";
import { autosize, interrupt, updateSend } from "./composer.js";
import { PROFILES, QUESTION_PROMPT, toolSafety } from "./config.js";
import { input } from "./dom.js";
import { chatFiles, draft, loadDraft, loadUploads, messageText, refEmoji, refsBlocked, saveDrafts } from "./drafts.js";
import { abortFollow, startFollowups } from "./followups.js";
import { afterKept, foldHistory, keepSid } from "./hermes.js";
import { renderHistory } from "./history.js";
import { parseContent, stripTools } from "./markdown.js";
import { refPrefix, takeRefs } from "./mentions.js";
import { pinLimit, pinMaxChars, pinText } from "./messages.js";
import { setPresence } from "./presence.js";
import { renderChat, updateLive } from "./render.js";
import { resyncActive } from "./resync.js";
import { column, scrollDown } from "./scroll.js";
import { activeReply, compactOptions, replies, save, settings } from "./state.js";
import { explainError, replayReply } from "./stream.js";
import { privateKey, uid } from "./util.js";
import { state } from "./state.js";

// Hermes's chat endpoint takes one request per turn and gives no run id to talk to, and its HTTP API documents only
// "stop a run". So: new messages wait in a tray and go out as ONE turn when the reply finishes, or "Steer now" stops
// the reply, keeps what it had said and sends them straight away (Hermes's own "interrupt + new message" behaviour).
const STEER_NOTE = "[I sent this while you were still working, so I interrupted you. Take it into account and carry on with the task.]\n\n";
export function enqueue(text, refs) {
  const reply = activeReply();
  if (!reply) return;
  reply.pending.push({ text, refs });
  input.value = ""; draft().text = ""; saveDrafts(); autosize(); renderQueue(); updateSend(); scrollDown(true);
}
export function steerNow() {
  const reply = activeReply();
  if (!reply) return;
  const v = messageText(); if (v && !refsBlocked()) enqueue(v, takeRefs());
  if (!reply.pending.length) return;
  reply.steer = true; interrupt(reply);
}
export function renderQueue() {
  const old = column.querySelector(".queue"); if (old) old.remove();
  const reply = activeReply(), pending = reply?.pending;
  if (!pending?.length) return;
  const q = document.createElement("div"); q.className = "queue"; q.setAttribute("aria-label", "Messages waiting for this reply");
  pending.forEach((p) => {
    const b = document.createElement("div"); b.className = "qmsg";
    b.innerHTML = '<span></span><button type="button" aria-label="Remove this message" title="Remove"><svg width="14" height="14"><use href="#i-x"/></svg></button>';
    b.firstChild.textContent = p.text + (p.refs && p.refs.length ? "\n" + p.refs.map((r) => refEmoji(r) + " " + r.title).join("  ") : "");
    b.lastChild.onclick = () => { reply.pending = pending.filter((item) => item !== p); renderQueue(); updateSend(); scrollDown(); };
    q.appendChild(b);
  });
  const n = document.createElement("div"); n.className = "qnote"; n.innerHTML = "<span></span><button type=\"button\">Steer now</button>";
  n.firstChild.textContent = pending.length > 1 ? `${pending.length} messages wait for this reply` : "Waits for this reply to finish";
  n.lastChild.title = "Stop the reply here and send these now (Ctrl+Enter)"; n.lastChild.onclick = steerNow;
  q.appendChild(n); column.appendChild(q);
}
// When a reply ends: send what's waiting (as one turn), or hand it back to the composer if the reply was stopped or failed
function takeQueue(c, m, info, recover) {
  const items = info.pending;
  if (!items.length) return false;
  if (m.error || info.userStop || recover) {
    const d = draft(c.id);
    d.text = [...items.map((p) => p.text), ...(d.text.trim() ? [d.text] : [])].join("\n\n");
    d.refs = items.flatMap((p) => p.refs || []).concat(d.refs);
    saveDrafts();
    if (state.activeId === c.id) loadDraft();
    return false;
  }
  const cut = info.steer && m.stopped;
  if (cut) m.steered = true;
  items.forEach((p) => c.messages.push({ id: uid(), role: "user", content: p.text, t: Date.now(), ...(p.refs && p.refs.length ? { refs: p.refs } : {}), ...(cut ? { steer: true } : {}) }));
  return true;
}

export const partsOf = (content) => typeof content === "string" ? [{ type: "text", text: content }] : content;
export const chatText = (content) => typeof content === "string" ? content : content.filter((p) => p.type === "text").map((p) => p.text).join("");
export const mergeContent = (before, after) => typeof before === "string" && typeof after === "string" ? before + after : [...partsOf(before), ...partsOf(after)];

async function buildMessages(c, mood) {
  const lastUser = c.messages.findLastIndex((m) => m.role === "user");
  const lastTurn = c.messages.slice(c.messages.slice(0, lastUser).findLastIndex((m) => m.role === "assistant" && stripTools(m.content || "")) + 1, lastUser + 1);
  const recent = chatFiles(lastTurn);
  const currentFiles = new Set(recent.map((r) => r.key));
  const older = chatFiles(c.messages).filter((r) => !currentFiles.has(r.key)).reverse();
  const selected = [];
  let available = 12 * 1024 * 1024;
  for (const r of [...recent, ...older]) {
    const size = r.kind === "image" ? Math.ceil(r.size * 4 / 3) + 32 : r.size * 2;
    if (size <= available) { selected.push(r); available -= size; }
    else if (currentFiles.has(r.key)) throw new Error("These queued attachments are too large to send as one turn. Send them in smaller groups.");
  }
  const uploads = await loadUploads(selected);
  for (const [key, data] of uploads) {
    if (typeof data === "string") continue;
    if (currentFiles.has(key)) throw new Error("An attachment is missing from this browser. Edit the message and attach it again.");
    uploads.delete(key);
  }
  const msgs = [];
  let sys = settings.persona && settings.prompt.trim() ? settings.prompt.trim() : "";
  if (sys && settings.name) sys += `\nThe person you're talking to is called ${settings.name}.`;
  if (PROFILES[mood]) sys = (sys ? sys + "\n" : "") + PROFILES[mood];
  sys = (sys ? sys + "\n\n" : "") + QUESTION_PROMPT;
  const compact = compactOptions(c);
  if (compact.enabled) {
    const pins = c.messages.filter((m) => m.pinned).map((m) => ({ role: m.role, text: pinText(m) }))
      .filter((m) => m.text.length && m.text.length <= pinMaxChars).slice(0, pinLimit);
    sys += "\n\n[jammy-progressive-context-v1] " + JSON.stringify({ keep: compact.keep, pins });
  }
  if (sys) msgs.push({ role: "system", content: sys });
  // Messages sent in a row (queued or steered) go to Hermes as one user turn
  let inUser = false, noted = false;
  c.messages.forEach((m) => {
    if (m.role === "user") {
      const note = m.steer && !noted ? STEER_NOTE : ""; if (m.steer) noted = true;
      const text = (inUser ? "\n\n" : "") + note + refPrefix(m, uploads) + m.content;
      const images = (m.refs || []).filter((r) => r.kind === "image" && uploads.has(r.key)).map((r) => ({ type: "image_url", image_url: { url: uploads.get(r.key) } }));
      const content = images.length ? [...partsOf(text), ...images] : text;
      if (inUser) {
        const turn = msgs.at(-1);
        turn.content = mergeContent(turn.content, content);
      } else msgs.push({ role: "user", content });
      inUser = true;
    } else { const t = stripTools(m.content || ""); if (t) { msgs.push({ role: "assistant", content: t }); inUser = false; noted = false; } }
  });
  return msgs;
}

export async function run(c, previous) {
  if (replies.has(c.id)) return;
  abortFollow(c.id);
  const { mood } = settings;
  const m = previous || { id: uid(), role: "assistant", content: "", t: Date.now(), tt: [] };
  let sid = c.hid, ks;
  if (!previous) {
    ks = keepSid(c);
    sid = ks.sid;
    m.reply = privateKey();
    if (toolSafety && state.permissionsMode === "turbo") m.turbo = true;
    c.messages.push(m); c.updated = Date.now();
  }
  const controller = new AbortController();
  const info = { convId: c.id, msgId: m.id, controller, mood, steer: false, userStop: false, pending: [], approvals: new Map(), permissionsMode: m.turbo ? "turbo" : "auto" };
  replies.set(c.id, info);
  save(); renderHistory();
  if (state.activeId === c.id) { renderChat(); updateSend(); }

  // Rendering a long reply re-renders all of its Markdown, so paint at most once a frame, and back off further when a
  // paint is slow. Tool timings only change when a line ends or text follows a running tool, so the reply is
  // re-parsed only then rather than on every token.
  let frame = 0, lastPaint = 0, paintCost = 0, recover = false;
  const paint = () => {
    if (frame) return;
    frame = requestAnimationFrame(function tick(at) {
      if (at - lastPaint < paintCost * 3) { frame = requestAnimationFrame(tick); return; }
      frame = 0;
      if (state.activeId !== c.id) return;
      const started = performance.now();
      updateLive(m);
      lastPaint = performance.now(); paintCost = lastPaint - started;
    });
  };
  const push = (s) => {
    m.content += s;
    if (s.includes("\n") || m.tt.some((t) => !t.e)) {
      const now = sink.now ?? Date.now(); const parts = parseContent(m.content, true);
      m.tt.forEach((t) => { if (!t.e && (m.tt.length < parts.toolCount || parts.at(-1)?.type === "text")) t.e = now; });
      while (m.tt.length < parts.toolCount) m.tt.push({ s: now });
    }
    paint();
  };
  const toolCalls = {};
  const sink = {
    sid,
    think: (s) => { const now = sink.now ?? Date.now(); m.reasoning = (m.reasoning || "") + s; m.tk = m.tk ? { s: m.tk.s, e: now } : { s: now, e: now }; paint(); },
    full: (s) => { const k = parseContent(m.content, false).toolCount; (m.full || (m.full = {}))[k] = s; },
  };
  try {
    let history;
    if (!previous) {
      const messages = await buildMessages(c, mood);
      history = ks.sid && ks.fresh ? foldHistory(messages) : messages;
      controller.signal.throwIfAborted();
    }
    await replayReply(m, history, info, push, toolCalls, sink);
  } catch (err) {
    if (err.name === "AbortError") m.stopped = true;
    else if (err.kind === "reply-missing" && sid && settings.keepInHermes && !info.userStop && !info.steer) recover = true;
    else m.error = explainError(err);
  } finally {
    if (frame) cancelAnimationFrame(frame);
    const now = sink.ms == null ? Date.now() : m.t + sink.ms;
    m.tt.forEach((t) => { if (!t.e) t.e = now; });
    if (!recover) m.ms = now - m.t;
    delete m.reply;
    delete m.turbo;
    replies.delete(c.id);
    if (state.convs.includes(c)) {
      c.updated = Date.now();
      if (sink.kept) { c.kept = true; c.hsync = c.hid; afterKept(c); }
      const next = takeQueue(c, m, info, recover);
      if (!next && !recover && !m.stopped && (state.activeId !== c.id || document.hidden)) c.unreadReply = true;
      save();
      if (next) run(c);
      else {
        if (state.activeId === c.id) { renderChat(); updateSend(); setPresence(m.error ? "err" : ""); }
        startFollowups(c, m);
        renderHistory();
        if (recover && state.activeId === c.id) resyncActive();
      }
    } else deleteHermesHistory(c);
  }
}
