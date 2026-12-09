// Markdown rendering, code-block actions, and parsing tool lines and question cards out of a reply.
import { QUESTION_FENCE } from "./config.js";
import { esc } from "./util.js";

const hasMarked = typeof window.marked !== "undefined";
if (hasMarked) marked.setOptions({ gfm: true, breaks: true });
export function renderMd(text) {
  if (!hasMarked || !window.DOMPurify) return miniMd(text);
  const fences = (text.match(/^```/gm) || []).length;
  const html = marked.parse(fences % 2 ? text + "\n```" : text);
  return DOMPurify.sanitize(html);
}
function miniMd(text) {
  const out = [];
  text.split(/^```/m).forEach((b, i) => {
    if (i % 2) { const nl = b.indexOf("\n"); const lang = nl > 0 ? b.slice(0, nl).trim() : ""; out.push(`<pre><code class="language-${esc(lang)}">${esc(nl >= 0 ? b.slice(nl + 1) : b).replace(/\n$/, "")}</code></pre>`); return; }
    b.split(/\n{2,}/).forEach((p) => { if (p.trim()) out.push("<p>" + esc(p).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/\n/g, "<br>") + "</p>"); });
  });
  return out.join("");
}
const fileExtensions = { javascript: "js", typescript: "ts", python: "py", markdown: "md", plaintext: "txt", text: "txt", bash: "sh", shell: "sh", powershell: "ps1", rust: "rs", ruby: "rb", go: "go", csharp: "cs", cpp: "cpp", dockerfile: "dockerfile", yml: "yaml" };
export function downloadText(text, name) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url; link.download = name;
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function decorate(el, finished) {
  el.querySelectorAll("a").forEach((a) => { a.target = "_blank"; a.rel = "noopener noreferrer"; });
  el.querySelectorAll("table").forEach((t) => { const w = document.createElement("div"); w.className = "tbl"; t.replaceWith(w); w.appendChild(t); });
  el.querySelectorAll("pre").forEach((pre, index) => {
    const code = pre.querySelector("code");
    const m = code && /language-([\w+#-]+)/.exec(code.className || "");
    const wrap = document.createElement("div"); wrap.className = "codeblock";
    wrap.innerHTML = `<div class="bar"><i></i><i></i><span></span><button type="button">Copy</button></div>`;
    wrap.querySelector("span").textContent = m ? m[1] : "code";
    const btn = wrap.querySelector("button"); btn.onclick = () => copyText(code ? code.innerText : pre.innerText, btn);
    if (finished) {
      const lang = m?.[1].toLowerCase() || "";
      const extension = Object.hasOwn(fileExtensions, lang) ? fileExtensions[lang] : /^[a-z0-9]{1,12}$/.test(lang) ? lang : "txt";
      const save = document.createElement("button"); save.type = "button"; save.textContent = "Download";
      save.onclick = () => downloadText(code?.textContent ?? pre.textContent, "jammy-snippet-" + (index + 1) + "." + extension);
      wrap.firstChild.appendChild(save);
    }
    pre.replaceWith(wrap); wrap.appendChild(pre);
  });
}
export function copyText(text, label) {
  const done = () => { const o = label.dataset.label || label.textContent; label.dataset.label = o; label.textContent = "Copied"; setTimeout(() => (label.textContent = o), 1200); };
  const fallback = () => { const t = document.createElement("textarea"); t.value = text; t.style.cssText = "position:fixed;opacity:0"; document.body.appendChild(t); t.select(); try { document.execCommand("copy"); done(); } catch {} t.remove(); };
  try { navigator.clipboard.writeText(text).then(done, fallback); } catch { fallback(); }
}

// Hermes streams tool progress inline in the content, e.g.  `💻 terminal: "df -h"`  on its own line.
const TOOL_LINE = /^\s*`?\s*(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*)\s*([A-Za-z_][\w.\-]*)(?:\s*[:(]\s*(.*?)\)?)?\s*`?\s*$/u;
const TOOL_PREFIX = /^\s*`?\s*\p{Extended_Pictographic}/u;
export function parseContent(raw, live) {
  const parts = []; let text = []; let n = 0;
  const lines = raw.split("\n");
  const flush = () => { const t = text.join("\n"); if (t.trim()) parts.push({ type: "text", text: t }); text = []; };
  lines.forEach((line, i) => {
    const partial = live && i === lines.length - 1;
    if (partial && TOOL_PREFIX.test(line) && line.length < 200) return;
    const m = !partial && line.length < 400 && TOOL_LINE.exec(line);
    if (m) {
      flush();
      let last = parts[parts.length - 1];
      if (!last || last.type !== "tools") { last = { type: "tools", items: [] }; parts.push(last); }
      last.items.push({ i: n++, emoji: m[1], name: m[2], detail: (m[3] || "").replace(/^"|"$/g, "") });
    } else text.push(line);
  });
  flush();
  parts.toolCount = n;
  return parts;
}
export const stripTools = (raw) => parseContent(questionBody(raw), false).filter((p) => p.type === "text").map((p) => p.text).join("\n\n").trim();
export const prettyArgs = (a) => { try { return JSON.stringify(JSON.parse(a), null, 2); } catch { return a; } };
export const toolsOf = (m) => parseContent(m.content || "", false).filter((p) => p.type === "tools").flatMap((p) => p.items);

function inCodeFence(text) {
  let open = "";
  for (const [, marker, after] of text.matchAll(/^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)/gm)) {
    if (!open) open = marker;
    else if (marker[0] === open[0] && marker.length >= open.length && !after.trim()) open = "";
  }
  return !!open;
}

function answerOptions(values, recommended) {
  const key = (value) => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  const clean = values.map(key).filter((v) => v && v.length <= 100);
  const options = [...new Map(clean.map((v) => [v.toLowerCase(), v])).values()];
  const preferred = options.length > 1 ? options.find((v) => v.toLowerCase() === key(recommended).toLowerCase()) : undefined;
  return preferred ? { options: [preferred, ...options.filter((v) => v !== preferred)], recommended: preferred } : { options };
}

function parseQuestionPayload(payload, bare = false) {
  let json;
  try { json = JSON.parse(payload); } catch { return null; }
  const question = typeof json?.question === "string" ? json.question.replace(/\s+/g, " ").trim() : "";
  if (!question || question.length > 240 || !Array.isArray(json.options) || json.options.length > 4) return null;
  if (bare && (!/[?؟？]$/.test(question) || Object.keys(json).some((key) => !["question", "options", "recommended"].includes(key)) ||
    json.options.some((value) => typeof value !== "string"))) return null;
  return { question, ...answerOptions(json.options, json.recommended) };
}

function fencedQuestion(raw, live) {
  const offset = raw.lastIndexOf("\n" + QUESTION_FENCE);
  let start = offset >= 0 ? offset + 1 : raw.startsWith(QUESTION_FENCE) ? 0 : -1;
  if (start < 0 && live) {
    const tailStart = raw.lastIndexOf("\n") + 1, tail = raw.slice(tailStart);
    if (tail.length > 3 && QUESTION_FENCE.startsWith(tail)) start = tailStart;
  }
  if (start < 0 || inCodeFence(raw.slice(0, start))) return null;
  const footer = raw.slice(start);
  if (live && (QUESTION_FENCE.startsWith(footer) || /^\x60{3}jammy-question[ \t]*\r?\n/.test(footer))) return { start };
  const match = /^\x60{3}jammy-question[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}[ \t]*\s*$/.exec(footer);
  const question = match && parseQuestionPayload(match[1]);
  return question ? { start, ...question } : null;
}

function questionFooter(raw, live) {
  const fenced = fencedQuestion(raw, live);
  if (fenced || live) return fenced;
  const from = Math.max(0, raw.length - 8192);
  const tail = raw.slice(from).trimEnd();
  if (!tail.endsWith("}")) return null;
  for (const match of [...tail.matchAll(/^ {0,3}\{(?=[ \t]*(?:["\r\n]|$))/gm)].reverse()) {
    const start = from + match.index;
    if (start && raw[start - 1] !== "\n") continue;
    const question = parseQuestionPayload(tail.slice(match.index), true);
    if (question && !inCodeFence(raw.slice(0, start))) return { start, ...question };
  }
  return null;
}

export function questionBody(raw, live = false) {
  const footer = questionFooter(raw, live);
  if (!footer) return raw;
  const body = raw.slice(0, footer.start);
  if (live) return body;
  const options = footer.options.map((v, i) => (i + 1) + ". " + v + (v === footer.recommended ? " (recommended)" : ""));
  return body + footer.question + (options.length ? "\n\n" + options.join("\n") : "");
}

export function replyQuestion(raw) {
  const footer = questionFooter(raw, false);
  if (footer) return footer;
  const lines = raw.trimEnd().split("\n");
  const options = [];
  let recommended;
  const recommendation = /^recommended:\s*|\s+(?:\(recommended\)|[—–-]\s*recommended)[.!]?$/i;
  while (lines.length && options.length < 5) {
    const choice = /^\s*(?:\d{1,2}[.)]|[A-D][.)]|[-*])\s+(.+)$/.exec(lines.at(-1));
    if (!choice) break;
    const label = choice[1].trim().replace(/\*\*([^*]+)\*\*/g, "$1");
    const option = label.replace(recommendation, "").trim();
    if (option !== label) recommended = option;
    options.unshift(option);
    lines.pop();
  }
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  const line = lines.at(-1) || "";
  if (/^[ \t]{4}|^\s*>/.test(line)) return null;
  const question = line.trim().replace(/^#{1,6}\s+|^\*{1,2}|\*{1,2}$/g, "");
  if (!/[?؟？]$/.test(question) || question.length > 240 || options.length > 4 || !/^[\p{L}\p{N}¿“"']/u.test(question) || inCodeFence(lines.slice(0, -1).join("\n"))) return null;
  const start = lines.slice(0, -1).reduce((index, row) => index + row.length + 1, 0);
  const choosing = /\b(?:which|what)\b.*\b(?:prefer|pick|choose|select|want|like)\b|\b(?:would|do)\s+you\s+(?:like|prefer|want)\b|\b(?:should|shall)\s+(?:we|i)\s+(?:use|try|choose|go|start|pick|select|proceed|continue|take|set|do|change)\b/i.test(question);
  return { start, question, ...answerOptions(choosing || recommended ? options : [], recommended) };
}
