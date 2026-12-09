// Talking to Hermes through the Jammy server: the sessions API, session tags and transcripts.
import { renderHistory } from "./history.js";
import { prettyArgs } from "./markdown.js";
import { chatText, mergeContent, partsOf } from "./reply.js";
import { settings } from "./state.js";
import { uid } from "./util.js";
import { state } from "./state.js";

// Jammy tags every chat it starts with an explicit Hermes session id (X-Hermes-Session-Id: jammy-...), so Hermes keeps the
// chat and anything in Hermes's own list can be told apart. Hermes documents its /api/sessions routes only in part, so
// every response is read defensively, and any failure just leaves History showing Jammy's own chats.
export const JAMMY = "jammy-", AUX = "jammy-aux-", PAGE_N = 40;
// Helper calls (follow-up cards, greetings) are tagged jammy-aux-... and deleted straight after. Hermes also saved the ones
// sent before tagging existed under api-<hash> ids, which can't be told apart by id, so History recognises their opening text.
export const FOLLOW_HEAD = "Here is an exchange from a chat.";
const HELPER_RE = /^(?:Here is an exchange from a chat\.|It is [^\n]{0,100}?(?:The user is called|Their recent chats))/;
export const isHelper = (s) => s.id.startsWith(AUX) || HELPER_RE.test(s.preview) || HELPER_RE.test(s.title);
export const norm40 = (t) => String(t || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 40);
export const SRC = { api_server: "API", api: "API", cli: "Terminal", tui: "Terminal", desktop: "Desktop", acp: "Editor", telegram: "Telegram", discord: "Discord", slack: "Slack", whatsapp: "WhatsApp", signal: "Signal", matrix: "Matrix", email: "Email", sms: "SMS", webhook: "Webhook", cron: "Scheduled" };
export let remote = { list: [], raw: 0, loading: false, loaded: false, error: "", more: false, at: 0 };
export const wantsHermes = () => settings.showHermes !== false;
export const isJammySid = (id) => String(id).startsWith(JAMMY) && !String(id).startsWith(AUX);
export async function hermesApi(method, path, body) {
  const headers = body ? { "Content-Type": "application/json" } : {};
  let res;
  try { res = await fetch((path.startsWith("/v1/") ? "" : "/api") + path, { method, headers, body: body ? JSON.stringify(body) : undefined }); }
  catch (e) { throw Object.assign(new Error(e.message), { kind: "network" }); }
  if (!res.ok) throw Object.assign(new Error("http " + res.status), { kind: "http", status: res.status });
  const t = await res.text(); try { return t ? JSON.parse(t) : {}; } catch { return {}; }
}
// Chat request with the session tag. If Hermes (or CORS) refuses the tag, send the same request without it so chatting never breaks.
export async function hfetch(url, init, sid) {
  const go = (tag) => fetch(url, tag ? { ...init, headers: { ...init.headers, "X-Hermes-Session-Id": sid } } : init);
  if (!sid || state.sidOff) return { res: await go(false), sid: "" };
  let res;
  try { res = await go(true); }
  catch (e) { if (e.name === "AbortError") throw e; const r2 = await go(false); if (r2.ok) state.sidOff = true; return { res: r2, sid: "" }; }
  if (res.ok || ![400, 409, 422].includes(res.status)) return { res, sid };
  const r2 = await go(false);
  if (r2.ok && res.status !== 409) state.sidOff = true;
  return { res: r2, sid: "" };
}
export const auxId = () => AUX + uid();
export function dropAux(sid, n = 0) {
  if (!sid) return;
  hermesApi("DELETE", "/sessions/" + encodeURIComponent(sid)).catch((e) => { if (e.status !== 404 && n < 2) setTimeout(() => dropAux(sid, n + 1), n ? 20000 : 4000); });
}
export const dropHermes = (sid) => (isJammySid(sid) ? hermesApi("DELETE", "/sessions/" + encodeURIComponent(sid)).then(() => true, () => false) : Promise.resolve(false));

const tms = (v) => { if (v == null || v === "") return 0; if (typeof v === "string" && !/^[\d.]+$/.test(v.trim())) { const d = Date.parse(v); return isNaN(d) ? 0 : d; } const n = +v; return !n ? 0 : n < 1e11 ? n * 1000 : n; };
export const listFrom = (j) => (Array.isArray(j) ? j : (j && (j.sessions || j.items || j.data || j.results)) || []);
function normSession(r) {
  if (!r || typeof r !== "object") return null;
  const id = r.id || r.session_id; if (!id) return null;
  return { id: String(id), title: String(r.title || r.name || "").trim(), preview: String(r.preview || r.first_message || r.summary || "").replace(/\s+/g, " ").trim(), source: String(r.source || r.platform || r.origin || "").toLowerCase(), at: tms(r.last_active ?? r.updated_at ?? r.ended_at ?? r.started_at ?? r.created_at), count: +(r.message_count ?? r.messages_count ?? 0) || 0 };
}
export const remoteError = (e) => (e.kind === "network" ? "can't reach the Jammy server" : e.status === 401 || e.status === 403 ? "Hermes rejected the key" : e.status === 404 ? "this Hermes has no sessions API" : "Hermes returned " + e.status);
export function resetRemote() { remote = { list: [], raw: 0, loading: false, loaded: false, error: "", more: false, at: 0 }; }
export async function loadRemote(more) {
  if (!wantsHermes()) { resetRemote(); renderHistory(); return; }
  if (remote.loading) return;
  remote.loading = true; remote.error = ""; renderHistory();
  const off = more ? remote.raw : 0, lim = more ? PAGE_N : Math.min(200, Math.max(PAGE_N, remote.raw)); // a refresh keeps as many as were already loaded
  try {
    const j = await hermesApi("GET", `/sessions?limit=${lim}&offset=${off}`);
    const raw = listFrom(j); const got = raw.map(normSession).filter(Boolean);
    remote.list = more ? remote.list.concat(got.filter((g) => !remote.list.some((x) => x.id === g.id))) : got;
    remote.raw = off + raw.length; remote.loaded = true;
    remote.more = raw.length > 0 && (j && typeof j.has_more === "boolean" ? j.has_more : j && typeof j.total === "number" ? remote.raw < j.total : raw.length >= lim);
  } catch (e) { remote.error = remoteError(e); }
  finally { remote.loading = false; remote.at = Date.now(); renderHistory(); }
}
// Which Hermes session a chat's next turn goes to. Editing or regenerating rewrites the chat's history, so those turns
// start a fresh session (Hermes's copy is append-only); the old one stays in Hermes as it was.
// Hermes answers a tagged request from the session it has stored and ignores earlier turns in `messages`. So a session Hermes
// hasn't seen yet (a continued, edited or regenerated chat) gets its context folded into the first message instead.
export function keepSid(c) {
  if (!settings.keepInHermes) return { sid: "", fresh: false };
  c.hids = c.hids || [];
  if (!c.hid || c.fork) { c.hid = JAMMY + c.id + (c.hids.length ? "-" + (c.hids.length + 1) : ""); c.hids.push(c.hid); c.fork = false; c.hsync = ""; }
  else if (c.hsync === undefined) c.hsync = c.kept ? c.hid : ""; // chats saved before this was tracked
  return { sid: c.hid, fresh: c.hsync !== c.hid };
}
export function foldHistory(msgs) {
  const sys = msgs.filter((m) => m.role === "system"), rest = msgs.filter((m) => m.role !== "system");
  if (rest.length < 2) return msgs;
  const last = rest[rest.length - 1];
  let lines = rest.slice(0, -1).map((m) => (m.role === "user" ? "Me: " : "You: ") + chatText(m.content)), total = 0, cut = false;
  for (let i = lines.length - 1; i >= 0; i--) { total += lines[i].length; if (total > 60000) { lines = lines.slice(i + 1); cut = true; break; } }
  const intro = `[Our conversation so far, for context${cut ? " (the earliest messages are left out)" : ""}:]\n\n${lines.join("\n\n")}`;
  const earlierImages = rest.slice(-lines.length - 1, -1).flatMap((m) => Array.isArray(m.content) ? m.content.filter((p) => p.type === "image_url") : []);
  const current = mergeContent("\n\n[My new message:]\n\n", last.content);
  const content = earlierImages.length ? [...partsOf(intro), ...earlierImages, ...partsOf(current)] : mergeContent(intro, current);
  return [...sys, { role: "user", content }];
}
export function afterKept(c) {
  const tag = c.hid + "|" + c.title;
  if (c.hid && c.title && c.titleTag !== tag) { c.titleTag = tag; hermesApi("PATCH", "/sessions/" + encodeURIComponent(c.hid), { title: c.title }).catch(() => {}); }
  setTimeout(() => { if (wantsHermes()) loadRemote(); }, 1500);
}

// Messages from /api/sessions/{id}/messages (OpenAI-style rows) -> Jammy replies: a run of assistant and tool rows is one reply
const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (typeof p === "string" ? p : p && p.type === "text" ? p.text || "" : p && /image/.test(p.type || "") ? "[image]" : "")).filter(Boolean).join("\n") : "");
const TOOL_EMOJI = { terminal: "💻", shell: "💻", bash: "💻", read_file: "📂", write_file: "📝", patch: "✏️", edit_file: "✏️", search_files: "🔎", web_search: "🔍", web_extract: "🌐", browser: "🌐", memory: "🧠", execute_code: "🐍", todo: "📋", delegate_task: "🧩" };
const briefArgs = (args) => { let d = args; try { const o = JSON.parse(args); const v = o && typeof o === "object" ? (o.command ?? o.path ?? o.file_path ?? o.query ?? o.url ?? Object.values(o).find((x) => typeof x === "string") ?? JSON.stringify(o)) : o; d = typeof v === "string" ? v : JSON.stringify(v); } catch {} return JSON.stringify(String(d == null ? "" : d).replace(/\s+/g, " ").replace(/`/g, "'").slice(0, 150)); };
export function normMessages(j) {
  const arr = Array.isArray(j) ? j : (j && (j.messages || j.items || j.data)) || [];
  const out = [], counts = new Map(), calls = {}; let cur = null;
  const when = (r) => tms(r.timestamp ?? r.created_at ?? r.time);
  const rows = arr.filter((r) => r && typeof r === "object");
  if (rows.length > 1 && rows.every((r) => typeof r.id === "number")) rows.sort((a, b) => a.id - b.id);
  rows.forEach((r) => {
    if (!r || typeof r !== "object") return;
    const text = textOf(r.content).trim();
    if (r.role === "user") { cur = null; if (text) out.push({ id: uid(), role: "user", content: text, t: when(r) }); return; }
    if (r.role === "assistant") {
      if (!cur) { cur = { id: uid(), role: "assistant", content: "", t: when(r), tt: [], full: {} }; out.push(cur); }
      const rs = r.reasoning_content || r.reasoning; if (typeof rs === "string" && rs.trim()) cur.reasoning = (cur.reasoning ? cur.reasoning + "\n\n" : "") + rs.trim();
      if (text) cur.content += (cur.content && !cur.content.endsWith("\n") ? "\n" : "") + text + "\n";
      (r.tool_calls || []).forEach((tc) => {
        const f = (tc && tc.function) || tc || {}; const name = String(f.name || "tool"); let args = f.arguments; if (args && typeof args !== "string") args = JSON.stringify(args);
        const k = counts.get(cur) || 0; counts.set(cur, k + 1);
        cur.content += "`" + (TOOL_EMOJI[name] || "🔧") + " " + name + (args ? ": " + briefArgs(args) : "") + "`\n";
        cur.full[k] = args ? prettyArgs(args) : name;
        if (tc && tc.id) calls[tc.id] = { m: cur, k };
      });
      return;
    }
    if (r.role === "tool") { const c = calls[r.tool_call_id]; if (c && text) c.m.full[c.k] += "\n\n→ " + text.slice(0, 3000); }
  });
  return out.filter((m) => m.role === "user" || m.content.trim()).map((m) => { if (m.role === "assistant") m.content = m.content.trimEnd(); return m; });
}
