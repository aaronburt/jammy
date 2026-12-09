// Rendering a single message, its thinking and tools, and its reply actions.
import { renderApprovals } from "./approvals.js";
import { branchChat, editFrom } from "./chats.js";
import { regenerate } from "./composer.js";
import { jam } from "./config.js";
import { input } from "./dom.js";
import { draft, draftRefsChanged } from "./drafts.js";
import { fillFollow } from "./followups.js";
import { copyText, decorate, downloadText, parseContent, questionBody, renderMd, replyQuestion, stripTools } from "./markdown.js";
import { refChip } from "./mentions.js";
import { serveOutputs } from "./outputs.js";
import { setJam, setPresence } from "./presence.js";
import { column } from "./scroll.js";
import { active, activeReply, compactOptions, replies, save, settings } from "./state.js";
import { esc, secs, uid } from "./util.js";

export function msgEl(m, idx, conv) {
  const isLast = idx === conv.messages.length - 1;
  const d = document.createElement("div"); d.dataset.id = m.id;
  if (m.role === "user") {
    d.className = "msg user"; d.innerHTML = `<div class="bubble"></div>`; d.firstChild.textContent = m.content;
    if (m.refs && m.refs.length) { const rs = document.createElement("div"); rs.className = "refs"; m.refs.forEach((r) => rs.appendChild(refChip(r))); d.insertBefore(rs, d.firstChild); }
    const lastUser = !conv.messages.slice(idx + 1).some((x) => x.role === "user");
    const actions = document.createElement("div"); actions.className = "user-actions";
    if (lastUser && !replies.has(conv.id) && !conv.readonly) { const e = document.createElement("button"); e.type = "button"; e.className = "edit"; e.textContent = "Edit"; e.onclick = () => editFrom(conv, idx); actions.appendChild(e); }
    const pin = pinAction(conv, m);
    if (pin) actions.appendChild(pin);
    const branch = branchAction(conv, m);
    if (branch) actions.appendChild(branch);
    if (actions.childElementCount) d.appendChild(actions);
    return d;
  }
  d.className = "msg bot" + (isLast ? " last" : "");
  d.innerHTML = `${jam()}<div class="mbody"><div class="parts"></div><div class="approvals" aria-live="polite" hidden></div><div class="foot"></div><div class="follow" hidden></div></div>`;
  fillBot(d, m, isLast && !conv.readonly); fillFollow(d, m, conv);
  return d;
}

// Open/closed state of the thinking and tool-call disclosures. Kept for the session so a re-render while a reply streams
// never snaps them shut; until you touch one, thinking is open while Jammy is still only thinking and closed after.
const openState = new Map();
const isOpen = (key, dflt) => (openState.has(key) ? openState.get(key) : dflt);
function toggleOpen(key, el, btn) { const now = !el.classList.contains("open"); openState.set(key, now); el.classList.toggle("open", now); btn.setAttribute("aria-expanded", String(now)); }
const CHEV = '<svg class="chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M4 2.5 7.5 6 4 9.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
export function fillBot(d, m, isLast) {
  const reply = activeReply();
  const live = reply?.msgId === m.id;
  const partsEl = d.querySelector(".parts");
  const raw = m.content || "";
  const pendingReply = live || !!m.reply;
  const question = isLast && !pendingReply && !m.error && !m.stopped && !m.waiting ? replyQuestion(raw) : null;
  const parts = parseContent(question?.options.length > 1 ? raw.slice(0, question.start) : questionBody(raw, pendingReply), live);
  const tt = m.tt || [];
  const oldBody = partsEl.querySelector(".thought .body");
  const kept = oldBody ? { top: oldBody.scrollTop, end: oldBody.scrollHeight - oldBody.scrollTop - oldBody.clientHeight < 30 } : null;
  partsEl.innerHTML = "";
  let mood = live ? "think" : m.error ? "err" : "";
  let thoughtBody = null;
  if ((m.reasoning || "").trim()) {
    const thinking = live && !parts.length, key = "th:" + m.id, open = isOpen(key, settings.thinkView === "open" ? true : settings.thinkView === "closed" ? false : thinking);
    const box = document.createElement("div"); box.className = "thought" + (open ? " open" : "") + (thinking ? " live" : "");
    box.innerHTML = `<button type="button" aria-expanded="${open}">${CHEV}<span class="lbl"></span></button><div class="body"></div>`;
    const secsThought = m.tk && m.tk.e - m.tk.s >= 1500 ? secs(m.tk.e - m.tk.s) : "";
    box.querySelector(".lbl").textContent = thinking ? "Thinking…" : secsThought ? "Thought for " + secsThought : "Thoughts";
    thoughtBody = box.querySelector(".body"); thoughtBody.textContent = m.reasoning.trim();
    box.firstElementChild.onclick = () => toggleOpen(key, box, box.firstElementChild);
    partsEl.appendChild(box);
  }
  parts.forEach((p, pi) => {
    const lastPart = pi === parts.length - 1;
    if (p.type === "text") {
      const el = document.createElement("div"); el.className = "md"; el.innerHTML = renderMd(p.text); decorate(el, !live);
      if (live && lastPart) { let tail = el.lastElementChild; while (tail && /^(UL|OL)$/.test(tail.tagName) && tail.lastElementChild) tail = tail.lastElementChild; if (tail && !tail.classList.contains("codeblock") && !tail.classList.contains("tbl")) tail.classList.add("caret"); mood = "write"; }
      partsEl.appendChild(el); return;
    }
    const running = live && lastPart;
    const n = p.items.length, cur = p.items[n - 1];
    const total = p.items.reduce((a, it) => a + (tt[it.i] && tt[it.i].e ? tt[it.i].e - tt[it.i].s : 0), 0);
    const icons = [...new Set(p.items.map((x) => x.emoji))].slice(0, 4);
    const key = "tl:" + m.id + ":" + pi, open = isOpen(key, settings.thinkView === "open");
    const chip = document.createElement("button"); chip.type = "button"; chip.className = "tools" + (running ? " running" : "") + (open ? " open" : ""); chip.setAttribute("aria-expanded", String(open));
    chip.innerHTML = `${running ? '<span class="ring"></span>' : `<span class="stack">${icons.map((e) => `<b>${esc(e)}</b>`).join("")}</span>`}<span class="sum"></span><span class="dur"></span>${CHEV}`;
    chip.querySelector(".sum").textContent = running ? `Running ${cur.name}…` : `${n} tool${n > 1 ? "s" : ""} used`;
    chip.querySelector(".dur").textContent = !running && total ? secs(total) : "";
    chip.onclick = () => toggleOpen(key, chip, chip);
    if (running) mood = "tool";
    partsEl.appendChild(chip);
    const list = document.createElement("div"); list.className = "calls";
    p.items.forEach((it) => {
      const t = tt[it.i]; const dur = t && t.e ? secs(t.e - t.s) : running && it === cur ? "running…" : "";
      const el = document.createElement("div"); el.className = "call";
      el.innerHTML = `<header><span></span><b></b><span class="t"></span></header>`;
      el.querySelector("span").textContent = it.emoji; el.querySelector("b").textContent = it.name; el.querySelector(".t").textContent = dur;
      const full = (m.full && m.full[it.i]) || it.detail;
      if (full) { const pre = document.createElement("pre"); pre.textContent = full; el.appendChild(pre); }
      list.appendChild(el);
    });
    partsEl.appendChild(list);
  });
  if (thoughtBody && live && thoughtBody.clientHeight) thoughtBody.scrollTop = !kept || kept.end ? thoughtBody.scrollHeight : kept.top;
  const approvals = live ? reply.approvals : null;
  if (live && !approvals?.size && (parts.length ? parts[parts.length - 1].type === "tools" : !thoughtBody)) { const t = document.createElement("div"); t.className = "typing"; t.setAttribute("aria-label", "Jammy is working"); t.innerHTML = "<i></i><i></i><i></i>"; partsEl.appendChild(t); }
  if (m.waiting && !live) { const w = document.createElement("div"); w.className = "stopped"; w.textContent = "↻ checking Hermes for this reply…"; partsEl.appendChild(w); const t = document.createElement("div"); t.className = "typing"; t.innerHTML = "<i></i><i></i><i></i>"; partsEl.appendChild(t); }
  if (m.resynced && !live) { const w = document.createElement("div"); w.className = "stopped"; w.textContent = "↻ picked up from Hermes after a reload"; partsEl.appendChild(w); }
  if (m.stopped) { const s = document.createElement("div"); s.className = "stopped"; s.textContent = m.steered ? "↪ interrupted to take your new messages" : "■ stopped"; partsEl.appendChild(s); }
  if (m.error) { const e = document.createElement("div"); e.className = "err-card"; e.innerHTML = m.error; partsEl.appendChild(e); }
  setJam(d.querySelector(":scope > .jam"), mood);
  if (live) {
    renderApprovals(d.querySelector(".approvals"), m, approvals);
    if (approvals.size) setPresence("think", "Waiting for approval", "Review the tool action in this reply.");
    else setPresence(mood);
  }

  const foot = d.querySelector(".foot"); foot.innerHTML = "";
  if (live) return;
  const files = serveOutputs(m.outputs);
  if (files) foot.before(files);
  if (m.ms) { const s = document.createElement("span"); s.className = "stats"; s.textContent = secs(m.ms) + (parts.toolCount ? ` · ${parts.toolCount} tool${parts.toolCount > 1 ? "s" : ""}` : ""); foot.appendChild(s); }
  const copy = document.createElement("button"); copy.type = "button"; copy.innerHTML = `<svg width="14" height="14"><use href="#i-copy"/></svg><span>Copy</span>`;
  copy.onclick = () => copyText(stripTools(m.content || ""), copy.querySelector("span")); foot.appendChild(copy);
  const answer = stripTools(m.content || "");
  if (answer) {
    const download = replyAction("i-download", "Download reply", () => downloadText(answer + "\n", "jammy-reply.md"));
    const quote = replyAction("i-quote", "Quote", () => addQuote(selected || selectedReplyText(d) || answer));
    let selected = "";
    quote.title = "Quote selected text or the full reply";
    quote.addEventListener("pointerdown", () => { selected = selectedReplyText(d); });
    foot.append(download, quote);
    const pin = pinAction(active(), m);
    if (pin) foot.appendChild(pin);
  }
  const branch = branchAction(active(), m);
  if (branch) foot.appendChild(branch);
  if (isLast) { const re = document.createElement("button"); re.type = "button"; re.innerHTML = `<svg width="14" height="14"><use href="#i-redo"/></svg>Regenerate`; re.onclick = regenerate; foot.appendChild(re); }
}

function replyAction(icon, label, click) {
  const button = document.createElement("button"); button.type = "button";
  button.innerHTML = '<svg width="14" height="14" aria-hidden="true"><use href="#' + icon + '"/></svg><span></span>';
  button.lastChild.textContent = label; button.onclick = click;
  return button;
}

function branchAction(chat, message) {
  if (!chat || message.reply || message.waiting) return null;
  const button = replyAction("i-branch", "Branch here", () => branchChat(chat, message));
  button.className = "branch-action";
  button.disabled = replies.has(chat.id);
  return button;
}

export const pinText = (m) => m.role === "user" ? m.content : stripTools(m.content || "");
export const pinLimit = 5, pinMaxChars = 4000;

function pinAction(c, m) {
  if (!c || c.readonly || !compactOptions(c).enabled || m.reply || m.error || m.waiting) return null;
  const body = pinText(m);
  if (!body || body.length > pinMaxChars) return null;
  const button = replyAction("i-pin", "Pin to context", () => {
    if (!m.pinned && c.messages.filter((entry) => entry.pinned).length >= pinLimit) return;
    m.pinned = !m.pinned; c.updated = Date.now(); save();
    column.querySelectorAll(".pin-context").forEach(updatePin);
  });
  button.classList.add("pin-context");
  button.dataset.message = m.id;
  updatePin(button);
  return button;
}

function updatePin(button) {
  const c = active();
  const pinned = c.messages.find((m) => m.id === button.dataset.message)?.pinned === true;
  button.disabled = !pinned && c.messages.filter((m) => m.pinned).length >= pinLimit;
  button.setAttribute("aria-pressed", String(pinned));
  button.lastChild.textContent = pinned ? "Pinned" : "Pin";
  const label = pinned ? "Unpin from context" : button.disabled ? "You can pin up to five messages." : "Pin to context";
  button.setAttribute("aria-label", label);
  button.title = label;
}

function selectedReplyText(message) {
  const selection = getSelection();
  if (!selection || selection.isCollapsed) return "";
  const markdownFor = (node) => (node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement)?.closest(".md");
  const start = markdownFor(selection.anchorNode);
  return start && start === markdownFor(selection.focusNode) && message.contains(start) ? selection.toString().trim() : "";
}

function addQuote(text) {
  const limit = 4000;
  const title = text.replace(/\s+/g, " ").slice(0, 52);
  const d = draft();
  d.refs.push({ key: "quote:" + uid(), kind: "quote", title: title.length < text.trim().length ? title + "…" : title, ctx: text.slice(0, limit), cut: text.length > limit });
  draftRefsChanged(d); input.focus();
}
