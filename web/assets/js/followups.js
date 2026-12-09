// Follow-up suggestions and question cards under the latest reply.
import { send } from "./composer.js";
import { CHAT_URL } from "./config.js";
import { input } from "./dom.js";
import { draft } from "./drafts.js";
import { FOLLOW_HEAD, auxId, dropAux, hfetch } from "./hermes.js";
import { replyQuestion, stripTools, toolsOf } from "./markdown.js";
import { column, scrollDown } from "./scroll.js";
import { active, activeReply, replies, save, settings } from "./state.js";
import { actionButton, setDraft, textElement } from "./tools.js";
import { state } from "./state.js";

// Hermes writes them from the last question and answer; a local set is used as a fallback.
const followups = new Map();
const cleanQ = (s) => String(s).replace(/^[\s\-\d.)*•"'`]+|["'`]+\s*$/g, "").replace(/\s+/g, " ").trim();
const hashStr = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); };
const rotate = (a, n) => (a.length ? a.slice(n % a.length).concat(a.slice(0, n % a.length)) : a);
function localFollowups(q, a, nTools) {
  const h = hashStr(q), specific = [];
  const add = (...xs) => specific.push(...rotate(xs, h));
  if (/downloads|disk|storage/i.test(a) && /\|.*\|/.test(a)) add("Which files in Downloads are older than 90 days?", "Show me the 10 biggest files", "Can you clear out the safe stuff for me?");
  else if (/\b(web_search|sources?|rundown|latest)\b/i.test(a)) add("Which of those matters most for a laptop?", "Show me the sources you used", "Compare two of those options for me");
  else if (/```/.test(a)) add("Walk me through that code line by line", "How would I test this?", "What are the edge cases it misses?");
  else if ((a.match(/^\s*(?:[-*•]|\d+[.)])\s+/gm) || []).length >= 3) add("Which of these should I do first?", "Can you turn that into a checklist?", "What's the riskiest one?");
  if (nTools > 0) specific.push("What exactly did you run, and what did it show?");
  const generic = rotate(["Can you go into more detail?", "Give me a concrete example", "What could go wrong with this?", "What would you do next?", "Summarise that in two sentences"], h >> 3);
  return [...new Set([...specific, ...generic])].slice(0, 3);
}
async function aiFollowups(q, a, signal) {
  const brief = `${FOLLOW_HEAD}\n\nThe user asked: ${q.slice(0, 600)}\n\nYou answered: ${a.slice(0, 1800)}\n\nSuggest 3 follow-up questions the user is likely to ask next. Write each one the way the user would type it to you (first person, e.g. "How do I…?"), specific to this exchange, at most 12 words, and different in kind: one that digs deeper, one that applies it or asks for the next step, and one that questions or double-checks it. Do not use any tools. Reply with ONLY a JSON array of 3 strings, no markdown fences.`;
  const headers = { "Content-Type": "application/json" };
  const { res, sid: aux } = await hfetch(CHAT_URL, { method: "POST", signal, headers, body: JSON.stringify({ model: settings.model || "hermes-agent", messages: [{ role: "user", content: brief }], stream: false, reasoning_effort: "low", model_options: { reasoning_effort: "low" } }) }, auxId());
  dropAux(aux);
  if (!res.ok) throw new Error("http " + res.status);
  const j = await res.json(); const txt = j.choices?.[0]?.message?.content || "";
  const arr = JSON.parse((txt.match(/\[[\s\S]*\]/) || [""])[0]);
  const out = [...new Set(arr.map((x) => cleanQ(typeof x === "string" ? x : (x && (x.q || x.question)) || "")).filter((x) => x.length >= 8 && x.length <= 140))].slice(0, 3);
  if (out.length < 2) throw new Error("empty");
  return out;
}
const askedFor = (c, m) => { const i = c.messages.indexOf(m); const out = []; for (let k = i - 1; k >= 0 && c.messages[k].role === "user"; k--) out.unshift(c.messages[k].content); if (out.length) return out.join("\n\n"); for (let k = i - 1; k >= 0; k--) if (c.messages[k].role === "user") return c.messages[k].content; return ""; };
export function abortFollow(id) {
  followups.get(id)?.controller.abort();
  followups.delete(id);
}
export function startFollowups(c, m) {
  abortFollow(c.id);
  const a = stripTools(m.content || "");
  if (m.error || m.stopped || m.follow || !a || c.messages.at(-1) !== m || replyQuestion(m.content || "")) return;
  const q = askedFor(c, m), local = () => localFollowups(q, a, toolsOf(m).length);
  if (!settings.aiFollow) { m.follow = local(); save(); refreshFollow(c, m); return; }
  const ctl = new AbortController();
  const follow = { controller: ctl, messageId: m.id };
  followups.set(c.id, follow); refreshFollow(c, m);
  const to = setTimeout(() => ctl.abort(), 30000);
  aiFollowups(q, a, ctl.signal).catch(local).then((list) => {
    clearTimeout(to); if (followups.get(c.id) !== follow) return;
    followups.delete(c.id); m.follow = list; save(); refreshFollow(c, m);
  });
}
export function fillFollow(d, m, c) {
  const box = d.querySelector(".follow"); if (!box) return;
  box.innerHTML = "";
  const a = stripTools(m.content || "");
  const show = d.classList.contains("last") && !c.readonly && replies.get(c.id)?.msgId !== m.id && !m.reply && !m.error && !m.stopped && !m.waiting;
  const prompt = show ? replyQuestion(m.content || "") : null;
  const question = prompt?.options.length > 1 ? prompt : null;
  box.classList.toggle("question-card", !!question);
  box.hidden = !show || (!question && (!!prompt || !a));
  if (box.hidden) return;
  box.setAttribute("role", "group");
  if (question) {
    const foot = d.querySelector(".foot");
    if (box.nextElementSibling !== foot) foot.before(box);
    const title = document.createElement("h3");
    title.id = "question-" + m.id;
    title.textContent = question.question;
    box.removeAttribute("aria-label");
    box.setAttribute("aria-labelledby", title.id);
    const choices = document.createElement("div");
    choices.className = "question-options";
    for (const option of question.options) {
      const button = actionButton(option, () => {
        if (active() !== c || c.messages.at(-1) !== m) return;
        if (activeReply() || input.value.trim() || draft().refs.length) setDraft(option, true);
        else send(option, []);
      });
      if (option === question.recommended) {
        button.classList.add("recommended-option");
        const label = textElement("span", "Recommended");
        label.className = "recommendation";
        button.appendChild(label);
      }
      choices.appendChild(button);
    }
    const custom = actionButton("Write a reply", () => input.focus());
    custom.classList.add("write-reply");
    choices.appendChild(custom); box.append(title, choices);
    return;
  }
  const foot = d.querySelector(".foot");
  if (foot.nextElementSibling !== box) foot.after(box);
  box.removeAttribute("aria-labelledby");
  box.setAttribute("aria-label", "Suggested follow-up questions");
  if (followups.get(c.id)?.messageId === m.id && !m.follow) { box.innerHTML = '<div class="fcard skel" aria-hidden="true"><span class="ico">↳</span><span class="q"></span></div>'.repeat(3); return; }
  const list = m.follow || localFollowups(askedFor(c, m), a, toolsOf(m).length);
  list.forEach((text) => {
    const b = document.createElement("button"); b.type = "button"; b.className = "fcard";
    b.innerHTML = '<span class="ico" aria-hidden="true">↳</span><span class="q"></span>'; b.querySelector(".q").textContent = text;
    b.onclick = () => send(text); box.appendChild(b);
  });
}
function refreshFollow(c, m) { if (state.activeId !== c.id) return; const d = column.querySelector(`.msg[data-id="${m.id}"]`); if (d) { fillFollow(d, m, c); scrollDown(); } }
