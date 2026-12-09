// The History panel: Jammy chats, Hermes sessions, pins and search, and opening a chat.
import { deleteConv, newConv, titleFrom } from "./chats.js";
import { updateSend } from "./composer.js";
import { input } from "./dom.js";
import { drafts, loadDraft, moveDraft, saveDrafts } from "./drafts.js";
import { SRC, dropHermes, hermesApi, isHelper, isJammySid, loadRemote, norm40, normMessages, remote, remoteError, wantsHermes } from "./hermes.js";
import { renderAll, renderChat } from "./render.js";
import { run } from "./reply.js";
import { openReply, resyncActive, resyncTimer } from "./resync.js";
import { column, scrollPositions, scroller, updateJump } from "./scroll.js";
import { closeNav } from "./settings.js";
import { active, activeReply, replies, save, settings, ui } from "./state.js";
import { store } from "./storage.js";
import { $, esc, isPhone, uid } from "./util.js";
import { state } from "./state.js";

const chatHids = () => new Set(state.convs.flatMap((c) => c.hids || (c.hid ? [c.hid] : [])));
const kindOf = (s) => (isJammySid(s.id) ? "jammy" : s.source || "hermes");
export const labelOf = (s) => (isJammySid(s.id) ? "Jammy" : SRC[s.source] || (s.source ? s.source.replace(/[_-]+/g, " ") : "Hermes"));
const sTitle = (s) => s.title || s.preview?.slice(0, 60) || "Untitled session";
export const historyPattern = (term) => term ? new RegExp(term.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), "iu") : null;
export const chatPins = new Map(store.get("chatPins", []));
export const saveChatPins = () => store.set("chatPins", [...chatPins]);
export function histRows(pattern, f = ui.hfilter || "all") {
  const rows = [];
  state.convs.forEach((c) => {
    if (f === "other") return;
    if (pattern && !pattern.test(c.title) && !c.messages.some((m) => pattern.test(m.content || ""))) return;
    rows.push({ local: c, id: c.id, title: c.title || "New chat", at: c.updated, kind: c.kept ? "jammy" : "local" });
  });
  if (wantsHermes()) {
    const mine = chatHids();
    const firsts = new Set(state.convs.map((c) => { const u = c.messages.find((m) => m.role === "user"); return u ? norm40(u.content) : ""; }).filter(Boolean));
    const sessions = new Map(remote.list.map((s) => [s.id, s]));
    chatPins.forEach((s) => { if (s && !s.demo && !sessions.has(s.id)) sessions.set(s.id, s); });
    sessions.forEach((s) => {
      if (isHelper(s) || mine.has(s.id)) return;
      // chats from before tagging were saved by Hermes as api-<hash>; hide the copy of one that is still in this browser
      if (!isJammySid(s.id) && s.source === "api_server" && s.preview && firsts.has(norm40(s.preview))) return;
      const kind = kindOf(s); if (f === "jammy" && kind !== "jammy") return; if (f === "other" && kind === "jammy") return;
      const t = sTitle(s); if (pattern && !pattern.test(t) && !pattern.test(s.preview)) return;
      rows.push({ remote: s, id: "r:" + s.id, title: t, at: s.at, kind });
    });
  }
  return rows.sort((a, b) => b.at - a.at);
}
function toggleChatPin(row) {
  if (chatPins.has(row.id)) chatPins.delete(row.id);
  else chatPins.set(row.id, row.remote || null);
  saveChatPins(); renderHistory();
  $("convs").querySelector(`.history-pin[data-chat="${CSS.escape(row.id)}"]`)?.focus({ preventScroll: true });
}
let armed = "", armedT = 0;
function replyActivity(c) {
  const reply = replies.get(c.id);
  if (reply?.approvals.size) return "Needs approval";
  if (reply) return "Running";
  if (c.unreadReply) return c.messages.at(-1)?.error ? "Reply failed" : "New reply";
  return "";
}
function appendSearchMatches(nav, c, pattern) {
  for (const m of c.messages.slice().reverse()) {
    const content = m.content || "";
    const match = pattern.exec(content);
    if (!match) continue;
    const start = Math.max(0, match.index - 35), end = match.index + match[0].length;
    const b = document.createElement("button"); b.type = "button"; b.className = "conv-match";
    const mark = document.createElement("mark"); mark.textContent = match[0];
    b.append((m.role === "user" ? "You: " : "Jammy: ") + (start ? "…" : "") + content.slice(start, match.index), mark, content.slice(end, end + 65) + (end + 65 < content.length ? "…" : ""));
    b.onclick = () => open(c.id, m.id);
    nav.appendChild(b);
  }
}
const arm = (id) => { armed = id; clearTimeout(armedT); armedT = setTimeout(() => { armed = ""; renderHistory(); }, 3500); renderHistory(); };
export function renderHistory() {
  const showH = wantsHermes();
  $("hfilter").hidden = !showH; $("hfilter").querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.f === (ui.hfilter || "all"))));
  const note = $("hnote"); let msg = "", err = false, retry = false;
  if (showH && remote.error) { msg = "Hermes history unavailable: " + remote.error + "."; err = true; retry = true; }
  else if (showH && remote.loading && !remote.loaded) msg = "Loading Hermes sessions…";
  else if (state.sidOff && settings.keepInHermes !== false) { msg = "Hermes didn't accept the session tag, so new chats aren't being kept there. Check the Hermes version."; err = true; }
  note.hidden = !msg; note.className = "hnote" + (err ? " err" : ""); note.textContent = msg;
  if (retry) { const b = document.createElement("button"); b.type = "button"; b.textContent = "Retry"; b.onclick = () => loadRemote(); note.appendChild(b); }

  const nav = $("convs"); nav.innerHTML = "";
  const pattern = historyPattern(state.query.trim());
  const rows = histRows(pattern).sort((a, b) => Number(chatPins.has(b.id)) - Number(chatPins.has(a.id)));
  $("histCount").textContent = rows.length ? rows.length + (rows.length > 1 ? " chats" : " chat") : "";
  if (!rows.length) nav.innerHTML = `<div class="eyebrow">${pattern || (ui.hfilter && ui.hfilter !== "all") ? "No matches" : remote.loading ? "Loading…" : "No chats yet"}</div>`;
  const day = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const today = day(Date.now()); let lastLabel = "";
  rows.forEach((r) => {
    const pinned = chatPins.has(r.id);
    const d = r.at ? day(r.at) : 0; const label = pinned ? "Pinned" : d === today ? "Today" : d === today - 864e5 ? "Yesterday" : "Earlier";
    if (label !== lastLabel) { const l = document.createElement("div"); l.className = "eyebrow"; l.textContent = label; nav.appendChild(l); lastLabel = label; }
    const canDel = !!r.local || isJammySid(r.remote.id); const isArmed = canDel && armed === r.id;
    const chip = r.kind === "jammy" ? ["Jammy", "jammy", r.local ? "Started in Jammy and kept in Hermes" : "Started in Jammy, kept in Hermes"] : r.kind === "local" ? ["Local", "", "Only saved in this browser"] : [labelOf(r.remote), "", "From Hermes (" + labelOf(r.remote) + ")"];
    const b = document.createElement("button"); b.type = "button"; b.className = "conv" + (r.id === state.activeId ? " active" : "");
    if (r.id === state.activeId) b.setAttribute("aria-current", "true");
    b.innerHTML = `<span class="conv-label"><span class="t"></span></span>${isArmed ? "" : `<span class="src ${chip[1]}" title="${esc(chip[2])}">${esc(chip[0])}</span>`}${canDel ? `<span class="del${isArmed ? " armed" : ""}" role="button" aria-label="Delete chat">${isArmed ? "" : '<svg width="15" height="15"><use href="#i-trash"/></svg>'}</span>` : ""}`;
    b.querySelector(".t").textContent = r.title; b.title = r.title;
    const activity = r.local && replyActivity(r.local);
    if (activity) {
      const badge = document.createElement("span");
      badge.className = activity === "Running" ? "activity" : "activity attention";
      badge.textContent = activity;
      b.querySelector(".conv-label").appendChild(badge);
    }
    const del = b.querySelector(".del");
    if (isArmed) { del.textContent = r.local ? "Delete in Hermes too?" : "Delete from Hermes?"; del.setAttribute("aria-label", "Confirm: " + del.textContent); }
    b.onclick = (e) => {
      if (e.target.closest(".del")) {
        const risky = r.remote || (r.local.hids && r.local.hids.length);
        if (risky && !isArmed) { arm(r.id); return; }
        armed = ""; if (r.local) deleteConv(r.local.id); else deleteRemote(r.remote);
        return;
      }
      if (r.local) open(r.local.id); else openRemote(r.remote);
    };
    const entry = document.createElement("div"); entry.className = "history-entry";
    const pin = document.createElement("button");
    pin.type = "button"; pin.className = "icon-btn history-pin"; pin.dataset.chat = r.id;
    pin.setAttribute("aria-label", "Pin " + r.title); pin.setAttribute("aria-pressed", String(pinned));
    pin.title = pinned ? "Unpin chat" : "Pin chat";
    pin.innerHTML = '<svg width="16" height="16" aria-hidden="true"><use href="#i-pin"/></svg>';
    pin.onclick = () => toggleChatPin(r);
    entry.append(b, pin); nav.appendChild(entry);
    if (pattern && r.local) appendSearchMatches(nav, r.local, pattern);
  });
  if (showH && remote.more && !pattern) { const m = document.createElement("button"); m.type = "button"; m.className = "hmore"; m.textContent = remote.loading ? "Loading…" : "Show older Hermes sessions"; m.onclick = () => loadRemote(true); nav.appendChild(m); }
}
export function selectChat(id, replace = false) {
  const pending = id === null && drafts.get(null);
  if (pending && (pending.text || pending.refs.length)) {
    const c = newConv();
    c.title = titleFrom(pending.text);
    moveDraft(null, c.id);
    save();
  }
  const hash = id ? "#chat=" + encodeURIComponent(id) : "";
  if (location.hash !== hash) {
    const url = new URL(location.href);
    url.hash = hash;
    if (replace) history.replaceState(history.state, "", url);
    else history.pushState(history.state, "", url);
  }
  if (id !== state.activeId) {
    clearTimeout(resyncTimer);
    scrollPositions.set(state.activeId, { top: scroller.scrollTop, stick: state.stick });
    state.activeId = id;
    const position = scrollPositions.get(id);
    state.stick = position?.stick ?? true; state.restoredTop = position?.top ?? 0;
  }
  state.searchHit = "";
  loadDraft();
}
export function markReplyRead(c) {
  if (!c?.unreadReply || document.hidden) return false;
  delete c.unreadReply;
  return true;
}
export function open(id, messageId, replace = false) {
  state.view = null; selectChat(id, replace);
  if (markReplyRead(active()) || (id && !replace)) save();
  renderAll(); if (isPhone()) closeNav();
  if (messageId) {
    const target = column.querySelector(`.msg[data-id="${CSS.escape(messageId)}"]`);
    if (target) {
      state.stick = false; state.searchHit = messageId;
      target.classList.add("search-hit");
      target.tabIndex = -1; target.focus({ preventScroll: true });
      scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16;
      updateJump();
    }
  }
  const c = active(), last = c?.messages.at(-1);
  if (last?.reply && !activeReply()) run(c, last);
  else if (replace || (last && openReply(last))) resyncActive();
}

// A Hermes session, opened for reading (and continuing, which copies it into a Jammy chat)
export async function openRemote(s, replace = false) {
  const id = "r:" + s.id;
  const v = state.view = { id, remote: true, readonly: true, sid: s.id, own: isJammySid(s.id), label: labelOf(s), title: sTitle(s), messages: [], loading: true, failed: "", created: s.at, updated: s.at };
  selectChat(id, replace); renderAll(); if (isPhone()) closeNav();
  try {
    v.messages = normMessages(await hermesApi("GET", `/sessions/${encodeURIComponent(s.id)}/messages?inline_images=false&include_compacted=true`));
    if (!s.title && !s.preview && v.messages.length) v.title = titleFrom(v.messages[0].content);
  } catch (e) { v.failed = remoteError(e); }
  v.loading = false;
  if (state.view === v && state.activeId === id) { renderChat(); updateSend(); }
}
// Turn the session being viewed into a Jammy chat. A session Jammy started carries on in the same Hermes session; one
// from another app can't be continued through the API, so it becomes a new Jammy chat that starts from its transcript.
export function adopt(v) {
  const own = v.own;
  const c = { id: uid(), title: own ? v.title : "Continued: " + v.title, messages: v.messages, created: v.created || Date.now(), updated: Date.now() };
  if (own) { c.hid = v.sid; c.hids = [v.sid]; c.hsync = v.sid; c.kept = true; } else c.from = v.label;
  if (chatPins.delete(v.id)) { chatPins.set(c.id, null); saveChatPins(); }
  state.convs.push(c); moveDraft(v.id, c.id); state.view = null; selectChat(c.id); save();
  return c;
}
function continueView() { const v = active(); if (!v || !v.readonly || v.loading) return; adopt(v); renderAll(); input.focus(); }
export function remoteNote(v) {
  const n = document.createElement("div"); n.className = "remote-note";
  n.innerHTML = v.own ? `<span><b>Started in Jammy</b> and kept in Hermes. Reply to pick it up here.</span><button type="button">Continue</button>` : `<span><b>${esc(v.label)}</b> session from Hermes, read-only. Reply to carry on as a new Jammy chat.</span><button type="button">Continue in Jammy</button>`;
  n.querySelector("button").onclick = continueView;
  return n;
}
async function deleteRemote(s) {
  remote.list = remote.list.filter((x) => x.id !== s.id);
  const id = "r:" + s.id;
  if (chatPins.delete(id)) saveChatPins();
  drafts.delete(id); saveDrafts();
  if (state.activeId === id) { state.view = null; selectChat(null, true); renderAll(); } else renderHistory();
  if (!(await dropHermes(s.id))) { loadRemote(); }
}
