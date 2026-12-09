// The @ picker. Hermes expands its own @file: / @diff / @git: only in its terminal and messaging paths, never through the
// API, so Jammy does this itself. An attached chat becomes a transcript in front of the message; an attached skill becomes an
// instruction to load it. Skills come from GET /v1/skills; chats from Jammy's own list and from Hermes's sessions.
import { titleFrom } from "./chats.js";
import { autosize, updateSend } from "./composer.js";
import { nativeGoals } from "./config.js";
import { input } from "./dom.js";
import { draft, draftRefsChanged, isUpload, refEmoji, saveDrafts } from "./drafts.js";
import { hermesApi, listFrom, normMessages, remoteError } from "./hermes.js";
import { histRows, historyPattern, labelOf } from "./history.js";
import { stripTools } from "./markdown.js";
import { active } from "./state.js";
import { $ } from "./util.js";
import { state } from "./state.js";

const skillsError = (e) => (e.kind === "network" ? "can't reach Hermes" : e.status === 401 || e.status === 403 ? "Hermes rejected the key" : e.status === 404 ? "this Hermes has no skills list" : "Hermes returned " + e.status);
export async function loadSkills() {
  if (state.skills.loading) return;
  if ((state.skills.loaded && Date.now() - state.skills.at < 300000) || (state.skills.error && Date.now() - state.skills.at < 60000)) return;
  state.skills.loading = true; state.skills.error = "";
  try {
    const list = listFrom(await hermesApi("GET", "/v1/skills")).map((r) => (r && (r.name || r.id) ? { name: String(r.name || r.id), description: String(r.description || "").replace(/\s+/g, " ").trim(), category: String(r.category || "") } : null)).filter(Boolean);
    state.skills = { list, loaded: true, loading: false, error: "", at: Date.now() };
  } catch (e) { state.skills = { ...state.skills, loading: false, error: skillsError(e), at: Date.now() }; }
  if (state.mention) mentionUpdate();
}
const dayWord = (t) => { if (!t) return ""; const d = new Date(t); d.setHours(0, 0, 0, 0); const today = new Date(); today.setHours(0, 0, 0, 0); const diff = Math.round((today - d) / 864e5); return diff <= 0 ? "Today" : diff === 1 ? "Yesterday" : d.toLocaleDateString([], { month: "short", day: "numeric" }); };
export const goalCache = new Map(), goalRequests = new Map();
let mentionGoalsRequest;
export function goalSources() {
  const c = active();
  const sessions = new Map();
  const add = (id, title) => { if (id && !sessions.has(id)) sessions.set(id, { id, title }); };
  add(c?.sid || c?.hid, c?.title);
  for (const row of histRows(null, "all")) add(row.local?.hid || row.remote?.id, row.title);
  return [...sessions.values()].slice(0, 10);
}
const goalFresh = (id) => Date.now() - (goalCache.get(id)?.at || 0) < 15000;
async function fetchGoal(id, force) {
  if (goalRequests.has(id)) return goalRequests.get(id);
  if (!force && goalFresh(id)) return;
  const request = fetch("/api/goals/" + encodeURIComponent(id), { signal: AbortSignal.timeout(7500) })
    .then(async (res) => {
      if (!res.ok) throw new Error("Goals unavailable");
      goalCache.set(id, { goal: await res.json(), at: Date.now() });
    })
    .catch(() => goalCache.set(id, { error: true, at: Date.now() }))
    .finally(() => goalRequests.delete(id));
  goalRequests.set(id, request);
  return request;
}
export async function loadGoals(sources, force = false) {
  for (let i = 0; i < sources.length; i += 4) {
    await Promise.all(sources.slice(i, i + 4).map(({ id }) => fetchGoal(id, force)));
  }
}
export function goalReference(source, goal) {
  const title = titleFrom(goal.objective);
  return { kind: "goal", key: "g:" + source.id, title, name: source.title, sub: goal.status + " · " + source.title,
    ctx: "Chat: " + source.title + "\nStatus: " + goal.status + "\nObjective: " + goal.objective };
}
const goalQuery = /^goals?(?::|$)/i;
function mentionItems(q) {
  const lq = q.toLowerCase();
  const chats = histRows(historyPattern(q), "all").filter((r) => r.id !== state.activeId && (!r.local || r.local.messages.length)).slice(0, 6).map((r) => {
    const who = r.kind === "jammy" ? "Jammy" : r.kind === "local" ? "Local" : labelOf(r.remote);
    return { kind: "chat", key: "c:" + r.id, title: r.title, sub: [who, dayWord(r.at)].filter(Boolean).join(" · "), local: r.local, remote: r.remote };
  });
  const rank = (x) => (x.name.toLowerCase().startsWith(lq) ? 0 : 1);
  const sk = state.skills.list.filter((x) => !lq || x.name.toLowerCase().includes(lq) || x.description.toLowerCase().includes(lq)).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).slice(0, 6)
    .map((x) => ({ kind: "skill", key: "s:" + x.name, title: x.name, name: x.name, sub: x.description || x.category }));
  const goalTerm = (goalQuery.test(q) ? q.replace(/^goals?:?/i, "") : q).toLowerCase();
  const goals = nativeGoals ? goalSources().flatMap((source) => {
    const goal = goalCache.get(source.id)?.goal;
    return goal?.objective && (goal.objective.toLowerCase().includes(goalTerm) || source.title.toLowerCase().includes(goalTerm))
      ? [goalReference(source, goal)] : [];
  }).slice(0, 6) : [];
  return goalQuery.test(q) && nativeGoals ? goals : [...chats, ...goals, ...sk];
}
function mentionUpdate() {
  const pos = input.selectionStart == null ? input.value.length : input.selectionStart;
  const m = /(^|\s)@([^\s@]{0,40})$/.exec(input.value.slice(0, pos));
  if (!m) { mentionClose(); return; }
  const q = m[2];
  if (nativeGoals && goalQuery.test(q)) {
    const sources = goalSources();
    if (!mentionGoalsRequest && sources.some(({ id }) => !goalFresh(id))) {
      mentionGoalsRequest = loadGoals(sources).finally(() => { mentionGoalsRequest = null; if (state.mention) mentionUpdate(); });
    }
  } else loadSkills();
  const items = mentionItems(q);
  state.mention = { items, q, from: pos - q.length - 1, to: pos, sel: state.mention && state.mention.q === q ? Math.min(state.mention.sel, Math.max(0, items.length - 1)) : 0 };
  renderMention();
}
export function mentionClose() { state.mention = null; const el = $("mention"); el.hidden = true; el.innerHTML = ""; }
function renderMention() {
  const el = $("mention"); el.innerHTML = ""; el.hidden = false;
  const head = (t) => { const h = document.createElement("div"); h.className = "eyebrow"; h.textContent = t; el.appendChild(h); };
  const note = (t) => { const n = document.createElement("div"); n.className = "note"; n.textContent = t; el.appendChild(n); };
  state.mention.items.forEach((it, i) => {
    if (it.kind !== state.mention.items[i - 1]?.kind) head({ chat: "Chats", goal: "Goals", skill: "Skills" }[it.kind]);
    const b = document.createElement("button"); b.type = "button"; b.className = "opt"; b.setAttribute("role", "option"); b.setAttribute("aria-selected", String(i === state.mention.sel));
    b.innerHTML = `<span class="ico"></span><span class="tx"><span class="t"></span><span class="d"></span></span>`;
    b.querySelector(".ico").textContent = refEmoji(it); b.querySelector(".t").textContent = it.title; b.querySelector(".d").textContent = it.sub || "";
    b.onmousedown = (e) => e.preventDefault(); // keep focus in the box
    b.onclick = () => mentionPick(it); b.onmousemove = () => { if (state.mention.sel !== i) { state.mention.sel = i; renderMention(); } };
    el.appendChild(b);
    if (i === state.mention.sel) setTimeout(() => b.scrollIntoView({ block: "nearest" }), 0);
  });
  if (nativeGoals && goalQuery.test(state.mention.q)) {
    if (mentionGoalsRequest) note("Checking Hermes goals…");
    else if (!state.mention.items.length) note(goalSources().some(({ id }) => goalCache.get(id)?.error) ? "Some Hermes goals could not be loaded." : "No matching goals in recent chats.");
  } else {
    if (!state.mention.items.length) note(state.skills.loading ? "Loading skills…" : state.mention.q ? `Nothing matches “${state.mention.q}”.` : "No chats or skills to attach yet.");
    if (state.skills.error && !state.skills.list.length) note("Skills unavailable: " + state.skills.error + ".");
    if (nativeGoals && !state.mention.q) note("Type @goal to look up Hermes goals.");
  }
}
function mentionPick(it) {
  const v = input.value, before = v.slice(0, state.mention.from), after = v.slice(state.mention.to);
  input.value = before + after; draft().text = input.value; mentionClose(); addRef(it);
  saveDrafts(); autosize(); updateSend(); input.focus(); input.setSelectionRange(before.length, before.length);
}
export function addRef(it) {
  const d = draft();
  if (d.refs.some((r) => r.key === it.key)) return;
  const r = { key: it.key, kind: it.kind, title: it.title, name: it.name || "", sub: it.sub || "", ctx: it.ctx || "", loading: false, failed: "" };
  d.refs.push(r);
  if (it.kind === "chat") {
    if (it.local) r.ctx = transcriptOf(it.local.messages);
    else { r.loading = true; loadRefCtx(r, it.remote, d); }
  }
  draftRefsChanged(d);
}
async function loadRefCtx(r, s, d) {
  try { r.ctx = transcriptOf(normMessages(await hermesApi("GET", `/sessions/${encodeURIComponent(s.id)}/messages?inline_images=false`))); if (!r.ctx) r.failed = "nothing in it"; }
  catch (e) { r.failed = remoteError(e); }
  r.loading = false; draftRefsChanged(d);
}
export function transcriptOf(msgs, limit = 12000) {
  let t = msgs.map((m) => (m.role === "user" ? "Me: " + m.content : "You: " + stripTools(m.content || ""))).filter((x) => x.length > 5).join("\n\n");
  if (t.length > limit) t = "(the earlier part is left out)\n" + t.slice(-limit);
  return t;
}
export function refChip(r, removable) {
  const c = document.createElement("span"); c.className = "ref" + (r.loading ? " loading" : "") + (r.failed ? " failed" : "");
  c.innerHTML = '<i aria-hidden="true"></i><b></b>'; c.firstChild.textContent = refEmoji(r); c.lastChild.textContent = r.kind === "skill" ? "@" + r.title : r.title;
  if (isUpload(r)) c.firstChild.innerHTML = '<svg width="14" height="14" aria-hidden="true"><use href="#i-attach"/></svg>';
  if (r.kind === "quote") c.firstChild.innerHTML = '<svg width="14" height="14" aria-hidden="true"><use href="#i-quote"/></svg>';
  c.title = isUpload(r) ? r.failed || r.title : r.kind === "quote" ? r.title : r.kind === "goal" ? r.sub : r.failed ? "Couldn't load this chat: " + r.failed : r.kind === "skill" ? "Skill: " + (r.sub || r.title) : "Chat attached as context";
  if (removable) {
    const x = document.createElement("button"); x.type = "button"; x.className = "x"; x.setAttribute("aria-label", "Remove " + r.title); x.title = "Remove"; x.innerHTML = '<svg width="13" height="13"><use href="#i-x"/></svg>';
    x.onclick = () => {
      const d = draft();
      d.refs = d.refs.filter((a) => a !== r);
      $("fileStatus").textContent = ""; draftRefsChanged(d); input.focus();
    };
    c.appendChild(x);
  }
  return c;
}
export function renderRefs() {
  const el = $("refs"), refs = draft().refs;
  el.replaceChildren(...refs.map((r) => refChip(r, true))); el.hidden = !refs.length;
}
export function takeRefs() {
  const d = draft();
  const out = d.refs.filter((r) => !r.failed && !r.loading).map(({ key, kind, title, name, sub, ctx, size, cut }) => ({ key, kind, title, name, sub, ctx, size, cut }));
  d.refs = []; $("fileStatus").textContent = ""; draftRefsChanged(d);
  return out;
}
// What Hermes reads in front of the message
export function refPrefix(m, uploads) {
  if (!m.refs || !m.refs.length) return "";
  return m.refs.map((r) => {
    if (r.kind === "skill") return `[Use the "${r.name || r.title}" skill for this request: load it with your skill tools first, then follow its instructions.]`;
    if (r.kind === "image") return "[Image attachment: " + JSON.stringify(r.title) + "]";
    if (r.kind === "goal") return "[Hermes goal reference. Use this snapshot as context for my message. Do not run or modify the referenced goal.]" + "\n" + JSON.stringify(r.ctx) + "\n[End goal reference]";
    if (r.kind === "quote") return "[Quoted reply to use as context]\n" + r.ctx + (r.cut ? "\n[Quote shortened]" : "") + "\n[End quote]";
    if (r.kind === "file") {
      const header = "[Text attachment: " + JSON.stringify(r.title) + "]";
      return uploads.has(r.key) ? header + "\n" + uploads.get(r.key) + "\n[End of text attachment]" : header;
    }
    return `[Context: an earlier chat titled "${r.title}". Use it as background for my message below; don't answer it.]\n\n${r.ctx}\n\n[End of that chat.]`;
  }).join("\n\n") + "\n\n";
}
input.addEventListener("input", mentionUpdate);
input.addEventListener("click", mentionUpdate);
input.addEventListener("keyup", (e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") mentionUpdate(); });
input.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== input) mentionClose(); }, 150));
input.addEventListener("keydown", (e) => {
  if (!state.mention || e.isComposing) return;
  const n = state.mention.items.length;
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); mentionClose(); }
  else if (n && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); state.mention.sel = (state.mention.sel + (e.key === "ArrowDown" ? 1 : -1) + n) % n; renderMention(); }
  else if (n && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey) { e.preventDefault(); e.stopImmediatePropagation(); mentionPick(state.mention.items[state.mention.sel]); }
}, true);
