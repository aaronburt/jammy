// The message box: sending, regenerating and stopping.
import { newConv, titleFrom } from "./chats.js";
import { toolSafety } from "./config.js";
import { composer, input, sendBtn } from "./dom.js";
import { draft, messageText, moveDraft, refsBlocked, saveDrafts } from "./drafts.js";
import { adopt, selectChat } from "./history.js";
import { takeRefs } from "./mentions.js";
import { enqueue, run, steerNow } from "./reply.js";
import { column } from "./scroll.js";
import { active, activeReply } from "./state.js";
import { $, isPhone, uid } from "./util.js";
import { state } from "./state.js";

export function updateSend() {
  const reply = activeReply();
  const vc = active();
  const text = messageText();
  composer.classList.toggle("busy", !!reply);
  const mode = reply?.permissionsMode ?? state.permissionsMode;
  const permissions = $("permissionsMode");
  const showPermissions = toolSafety;
  $("permissionsField").hidden = !showPermissions;
  permissions.value = mode;
  permissions.dataset.mode = mode;
  permissions.disabled = !!reply;
  $("permissionsNote").hidden = !showPermissions || mode !== "turbo";
  column.querySelectorAll(".branch-action").forEach((button) => { button.disabled = !!reply; });
  $("freshSummaryBtn").disabled = !active()?.messages.length || !!reply;
  const has = !!text && !refsBlocked() && !vc?.loading;
  $("stopReplyBtn").hidden = !reply || !text;
  if (reply && !text) { sendBtn.disabled = false; sendBtn.innerHTML = `<svg width="17" height="17"><use href="#i-stop"/></svg>`; sendBtn.setAttribute("aria-label", "Stop"); sendBtn.title = "Stop"; }
  else if (reply) { sendBtn.disabled = !has; sendBtn.innerHTML = `<svg width="19" height="19"><use href="#i-up"/></svg>`; sendBtn.setAttribute("aria-label", "Add message"); sendBtn.title = "Add to this reply. Ctrl+Enter steers now."; }
  else { sendBtn.disabled = !has; sendBtn.innerHTML = `<svg width="19" height="19"><use href="#i-up"/></svg>`; sendBtn.setAttribute("aria-label", "Send"); sendBtn.title = "Send"; }
  input.placeholder = reply ? "Add another message…" : vc && vc.readonly ? "Reply to carry on in Jammy…" : isPhone() ? "Ask Jammy anything…" : "Ask Jammy anything… (type @ to add a chat or skill)";
}
export const autosize = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 220) + "px"; };
$("stopReplyBtn").onclick = () => stop(activeReply());
input.addEventListener("input", () => { draft().text = input.value; saveDrafts(); autosize(); updateSend(); });
$("permissionsMode").onchange = (event) => {
  state.permissionsMode = event.target.value === "turbo" ? "turbo" : "auto";
  updateSend();
};
input.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing || (state.mention && state.mention.items.length)) return;
  e.preventDefault();
  if (!activeReply()) { composer.requestSubmit(); return; }
  if (!messageText() || refsBlocked()) return; // Enter never stops a reply by accident
  if (e.ctrlKey || e.metaKey) steerNow(); else composer.requestSubmit();
});
composer.addEventListener("submit", (e) => {
  e.preventDefault(); const v = messageText();
  const blocked = refsBlocked();
  if (activeReply()) { if (v) { if (!blocked) enqueue(v, takeRefs()); } else stop(activeReply()); return; }
  if (v && !blocked && !active()?.loading) send(v, takeRefs());
});

export function send(text, refs) {
  if (activeReply()) return;
  let c = active(); if (c && c.readonly) { if (c.loading) return; c = adopt(c); }
  if (!c) { c = newConv(); moveDraft(null, c.id); selectChat(c.id); }
  if (!c.messages.length) c.title = titleFrom(text);
  c.messages.push({ id: uid(), role: "user", content: text, t: Date.now(), ...(refs && refs.length ? { refs } : {}) });
  input.value = ""; draft().text = ""; saveDrafts(); autosize();
  state.stick = true;
  run(c);
}
export function regenerate() {
  const c = active(); if (!c || activeReply() || c.readonly) return;
  if (c.hid) c.fork = true;
  while (c.messages.length && c.messages[c.messages.length - 1].role === "assistant") c.messages.pop();
  if (c.messages.length) run(c);
}
export function stop(reply) { if (reply) { reply.userStop = true; interrupt(reply); } }
export function interrupt(reply) {
  if (reply.wake) reply.wake(); else reply.controller.abort();
}
