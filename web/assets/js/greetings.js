// The new-chat screen: greetings and starter prompts.
import { send } from "./composer.js";
import { CHAT_URL, POOLS, STARTERS, jam } from "./config.js";
import { auxId, dropAux, hfetch } from "./hermes.js";
import { open } from "./history.js";
import { column } from "./scroll.js";
import { active, replies, settings } from "./state.js";
import { store } from "./storage.js";
import { actionButton, savedTasks, useTask } from "./tools.js";
import { $, esc } from "./util.js";
import { state } from "./state.js";

const bucket = () => { const h = new Date().getHours(); return h >= 23 || h < 5 ? "late" : h < 12 ? "morning" : h < 18 ? "afternoon" : "evening"; };
const recentChats = () => state.convs.filter((c) => c.messages.length).sort((a, b) => b.updated - a.updated);
const greetKey = () => settings.aiGreet
  ? JSON.stringify(["v2", new Date().toDateString(), bucket(), settings.name, recentChats().slice(0, 8).map((c) => c.title)])
  : null;
let greet = store.get("greet", null), gi = -1, greeting = false, greetFailed = "";

// Starter prompts from recent chats and the time of day, used when Hermes hasn't written any
function localStarters() {
  const out = recentChats().slice(0, 2).map((c) => {
    const t = c.title.replace(/\*/g, "").slice(0, 28).trim();
    return ["↩️", "Pick up: " + t, `Let's keep going on "${c.title}". What's the next step?`];
  });
  const by = {
    morning: ["🗓️", "Plan my morning", "Help me plan a focused morning around three tasks I'll give you."],
    afternoon: ["💻", "Check my system", "What's using the most disk space on this machine?"],
    evening: ["📝", "Wrap up the day", "Help me list what got done today and what carries over to tomorrow."],
    late: ["😴", "Quiet tidy-up", "Help me pick one small thing to finish tonight, and leave the rest for tomorrow."],
  };
  for (const s of [by[bucket()], ...STARTERS]) {
    if (out.length >= 4) break;
    if (!out.some((o) => o[1] === s[1])) out.push(s);
  }
  return out.slice(0, 4);
}
const formatHead = (h) => esc(h).replace(/\*([^*]+)\*/, '<span class="grad-text">$1</span>').replace(/\*/g, "");

async function ensureGreetings() {
  if (greeting || replies.size) return;
  const key = greetKey();
  if (!key || greet?.key === key || greetFailed === key) return;
  greeting = true; markShuffle();
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 45000);
  try {
    const recent = recentChats().slice(0, 8).map((c) => "- " + c.title).join("\n") || "(none yet)";
    const when = new Date().toLocaleString([], { weekday: "long", hour: "numeric", minute: "2-digit" });
    const brief = `It is ${when}. ${settings.name ? "The user is called " + settings.name + ". " : ""}Their recent chats:\n${recent}\n\nWrite fresh home-screen copy for your chat window. Do not use any tools. Reply with ONLY a JSON object, no markdown fences, shaped exactly like:\n{"greetings":[{"h":"headline","p":"one friendly line"}],"starters":[{"icon":"emoji","title":"short title","prompt":"a message the user could send"}]}\nGive 6 greetings and 4 starters. Keep headlines conversational and varied. Use at most 7 words per headline and emphasise one word with *asterisks*. Most headlines should stand on their own and suit the time of day. If there is a useful follow-up to a recent chat, turn the topic into a natural invitation. For example, turn "can you see my doorbell camera?" into "Want to check the *camera* feed?". Never start with "Back to", repeat a chat title verbatim, or assume the last task is unfinished. Use jam puns sparingly. Lines: at most 20 words. Starters should be natural follow-ups to the recent chats, or broadly useful if there are none.`;
    const messages = [];
    if (settings.persona && settings.prompt.trim()) messages.push({ role: "system", content: settings.prompt.trim() });
    messages.push({ role: "user", content: brief });
    const { res, sid: aux } = await hfetch(CHAT_URL, { method: "POST", signal: ctl.signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: settings.model || "hermes-agent", messages, stream: false }) }, auxId());
    dropAux(aux);
    if (!res.ok) throw new Error("http " + res.status);
    const j = await res.json(); const txt = j.choices?.[0]?.message?.content || "";
    const data = JSON.parse((txt.match(/\{[\s\S]*\}/) || [""])[0]);
    const list = (data.greetings || [])
      .filter((g) => g && typeof g.h === "string" && g.h.trim() && g.h.length < 90 && !/^back\s+to\b/i.test(g.h.replace(/\*/g, "").trim()))
      .map((g) => ({ h: g.h.trim(), p: String(g.p || "").slice(0, 160) }));
    const starters = (data.starters || []).filter((x) => x && x.title && x.prompt).slice(0, 4).map((x) => [String(x.icon || "✨").slice(0, 4), String(x.title).slice(0, 40), String(x.prompt).slice(0, 220)]);
    if (list.length < 2) throw new Error("empty");
    greet = { key, at: Date.now(), list, starters: starters.length === 4 ? starters : null };
    store.set("greet", greet);
  } catch { greetFailed = key; }
  finally { clearTimeout(to); greeting = false; const c = active(); if (!c || !c.messages.length) renderEmpty(); }
}

function markShuffle() { const b = $("shuffleBtn"); if (b) { b.classList.toggle("busy", greeting); b.lastChild.textContent = greeting ? "Writing fresh ones…" : "Another"; } }

export function renderEmpty() {
  column.classList.add("is-empty");
  const key = greetKey();
  const ai = key && greet?.key === key ? greet : null;
  const list = ai ? ai.list : POOLS[bucket()].map(([h, p]) => ({ h, p }));
  if (gi < 0) gi = Math.floor(Math.random() * 100);
  const g = list[gi % list.length];
  const starters = (ai && ai.starters ? ai.starters : localStarters()).slice(0, 2);
  const recent = recentChats().slice(0, 2);
  column.innerHTML = `
    <section class="hello">
      <div class="intro">
        <h2>${formatHead(g.h)}</h2>
      </div>
      <div class="pedestal">${jam()}</div>
      <div class="starters">${starters.map((s, i) => `<button type="button" class="starter" data-i="${i}"><span class="ico">${esc(s[0])}</span><b>${esc(s[1])}</b><span>${esc(s[2])}</span></button>`).join("")}</div>
      ${recent.length ? `<div class="resume"><span class="eyebrow">Pick up where you left off</span><div class="list">${recent.map((c) => `<button type="button" data-id="${c.id}">${esc(c.title)}</button>`).join("")}</div></div>` : ""}
    </section>`;
  column.querySelectorAll(".starter").forEach((b) => (b.onclick = () => send(starters[+b.dataset.i][2])));
  column.querySelectorAll(".resume button").forEach((b) => (b.onclick = () => open(b.dataset.id)));
  if (savedTasks.length) {
    const shortcuts = document.createElement("div");
    shortcuts.className = "task-shortcuts"; shortcuts.setAttribute("role", "group"); shortcuts.setAttribute("aria-label", "Saved tasks");
    shortcuts.append(...savedTasks.slice(0, 3).map((task) => actionButton(task.name, () => useTask(task))));
    column.querySelector(".starters").before(shortcuts);
  }
  const j = column.querySelector(".pedestal .jam");
  j.onclick = () => { j.classList.add("think"); setTimeout(() => j.classList.remove("think"), 1300); };
  ensureGreetings();
}
