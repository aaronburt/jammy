// Creating, deleting, branching and editing chats.
import { stop } from "./composer.js";
import { input } from "./dom.js";
import { draft, drafts, loadDraft, saveDrafts, sweepUploads } from "./drafts.js";
import { abortFollow } from "./followups.js";
import { dropHermes, loadRemote, wantsHermes } from "./hermes.js";
import { chatPins, open, saveChatPins, selectChat } from "./history.js";
import { renderAll } from "./render.js";
import { scrollPositions } from "./scroll.js";
import { active, compactOptions, replies, save } from "./state.js";
import { uid } from "./util.js";
import { state } from "./state.js";

export function newConv() { const c = { id: uid(), title: "New chat", messages: [], created: Date.now(), updated: Date.now() }; state.convs.push(c); return c; }
export function deleteHermesHistory(c) {
  if (c?.hids) Promise.all(c.hids.map(dropHermes)).then(() => { if (wantsHermes()) loadRemote(); });
}
export function deleteConv(id) {
  const gone = state.convs.find((c) => c.id === id);
  const reply = replies.get(id);
  abortFollow(id);
  state.convs = state.convs.filter((c) => c.id !== id);
  if (state.activeId === id) selectChat(null, true);
  scrollPositions.delete(id); drafts.delete(id); saveDrafts();
  if (chatPins.delete(id)) saveChatPins();
  save(); renderAll();
  if (reply) stop(reply);
  else deleteHermesHistory(gone);
  sweepUploads();
}
export const titleFrom = (s) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > 42 ? t.slice(0, 40).trimEnd() + "…" : t || "New chat"; };
export function branchChat(source, message) {
  if (replies.has(source.id) || source !== active()) return;
  const index = source.messages.indexOf(message);
  if (index < 0) return;
  const messages = structuredClone(source.messages.slice(0, index + 1));
  if (messages.some((entry) => entry.reply || entry.waiting)) return;
  for (const entry of messages) entry.id = uid();
  const now = Date.now();
  const chat = {
    id: uid(), title: (source.title || "New chat").slice(0, 246) + " (branch)",
    messages, compaction: { ...compactOptions(source) }, created: now, updated: now,
  };
  state.convs.push(chat);
  open(chat.id);
  input.focus();
}
export function editFrom(c, idx) {
  if (replies.has(c.id) || c.readonly || active() !== c) return;
  if (c.hid) c.fork = true;
  const d = draft();
  d.text = c.messages[idx].content;
  d.refs = (c.messages[idx].refs || []).map((r) => ({ ...r }));
  saveDrafts(); loadDraft();
  c.messages = c.messages.slice(0, idx); save(); renderAll(); input.focus();
}
