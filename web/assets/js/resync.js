// Catching up with Hermes after a reload.
import { hermesApi, normMessages } from "./hermes.js";
import { renderAll, renderChat } from "./render.js";
import { active, activeReply, replies, save, settings } from "./state.js";
import { state } from "./state.js";

export let resyncTimer = 0, lastResync = 0;
const tailFor = (h, text) => { for (let k = h.length - 1; k >= 0; k--) { const t = h[k].content.trim(); if (h[k].role === "user" && (t === text || t.endsWith("\n\n" + text))) return k; } return -1; };
export const openReply = (m) => !m || (m.role === "assistant" && !m.ms && !m.error && !m.stopped);
function applyResync(c, h) {
  const msgs = c.messages; let li = -1;
  for (let k = msgs.length - 1; k >= 0; k--) if (msgs[k].role === "user") { li = k; break; }
  if (li < 0) return "same";
  const tailL = msgs.slice(li + 1), last = tailL[tailL.length - 1], open = openReply(last);
  const hi = tailFor(h, msgs[li].content.trim());
  if (hi < 0) return open && last ? "waiting" : "same";
  const tailH = h.slice(hi + 1);
  if (open) {
    if (!tailH.length) return last ? "waiting" : "same";
    tailH[0].resynced = true; if (last) tailH[0].id = last.id;
    c.messages = [...msgs.slice(0, li + 1), ...tailH]; c.updated = Date.now(); return "changed";
  }
  if (tailH.length > tailL.length) { c.messages.push(...tailH.slice(tailL.length)); c.updated = Date.now(); return "changed"; }
  return "same";
}
export async function resyncActive(tries = 0) {
  clearTimeout(resyncTimer); if (!tries) lastResync = Date.now();
  const c = state.convs.find((x) => x.id === state.activeId);
  if (!c || state.view || activeReply() || !c.hid || c.fork || !settings.keepInHermes) return;
  const last = c.messages[c.messages.length - 1], count = c.messages.length;
  if (last?.reply) return;
  const unchanged = () => active() === c && !replies.has(c.id) && c.messages.length === count && c.messages[count - 1] === last;
  let h;
  try { h = normMessages(await hermesApi("GET", `/sessions/${encodeURIComponent(c.hid)}/messages?inline_images=false`)); }
  catch (e) { if (unchanged() && e.status === 404 && last?.role === "assistant" && openReply(last)) { last.waiting = false; last.stopped = true; save(); renderChat(); } return; }
  if (!unchanged()) return;
  const r = applyResync(c, h);
  if (r === "changed") { if (document.hidden) c.unreadReply = true; save(); renderAll(); }
  else if (r === "waiting") {
    if (tries < 10) { last.waiting = true; renderChat(); resyncTimer = setTimeout(() => resyncActive(tries + 1), 6000); }
    else { last.waiting = false; last.stopped = true; save(); renderChat(); }
  } else if (last && last.waiting) { last.waiting = false; renderChat(); }
}
