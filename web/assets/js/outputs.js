// Files Hermes generated for a reply: the list, downloads and previews.
import { actionButton, textElement } from "./tools.js";
import { $, isPrivateKey } from "./util.js";

const maxOutputSize = 50 * 1024 * 1024;
const outputMimes = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf" };
const textOutputTypes = new Set(["txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "xml", "yaml", "yml", "toml", "log", "html", "css", "js", "py", "rs", "sh", "sql", "svg"]);
export function normalizeOutputs(value) {
  if (!isPrivateKey(value?.id) || !Array.isArray(value.files)) return;
  const files = value.files.slice(0, 20).filter((f) => typeof f?.name === "string" && /^[^./\\:<>?"|*\p{Cc}][^/\\:<>?"|*\p{Cc}]*$/u.test(f.name)
    && f.name.length <= 255 && !/[ .]$/.test(f.name) && Number.isSafeInteger(f.size) && f.size >= 0 && f.size <= maxOutputSize);
  if (files.length) return { id: value.id, files: files.map(({ name, size }) => ({ name, size })) };
}
export function serveOutputs(outputs) {
  const manifest = normalizeOutputs(outputs);
  if (!manifest) return;
  const list = document.createElement("ul"); list.className = "output-list"; list.setAttribute("aria-label", "Generated files");
  for (const file of manifest.files) {
    const item = document.createElement("li"); item.className = "output-file";
    const label = textElement("span", file.name); label.className = "output-file-name";
    const size = file.size >= 1024 * 1024 ? (file.size / (1024 * 1024)).toFixed(1) + " MiB" : file.size >= 1024 ? (file.size / 1024).toFixed(1) + " KiB" : file.size + " B";
    label.appendChild(textElement("small", size));
    const url = "/api/outputs/" + manifest.id + "/" + encodeURIComponent(file.name);
    const download = textElement("a", "Download"); download.className = "btn"; download.href = url; download.download = file.name;
    download.setAttribute("aria-label", "Download " + file.name);
    const extension = file.name.split(".").at(-1).toLowerCase();
    const mime = Object.hasOwn(outputMimes, extension) ? outputMimes[extension] : textOutputTypes.has(extension) ? "text/plain" : "";
    const limit = (mime === "text/plain" ? 1 : 20) * 1024 * 1024;
    item.appendChild(label);
    if (mime && file.size <= limit) {
      const preview = actionButton("Preview", () => previewOutput(file, url, mime, limit));
      preview.setAttribute("aria-label", "Preview " + file.name);
      item.appendChild(preview);
    }
    item.appendChild(download); list.appendChild(item);
  }
  return list;
}
export const outputDialog = $("outputDialog");
let previewRequest, previewUrl;
function clearOutputPreview() {
  previewRequest?.abort(); previewRequest = null;
  $("outputBody").replaceChildren();
  if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
}
outputDialog.addEventListener("close", () => { if (!outputDialog.open) clearOutputPreview(); });
async function previewOutput(file, url, mime, limit) {
  clearOutputPreview();
  const controller = previewRequest = new AbortController();
  const status = $("outputStatus"), body = $("outputBody");
  $("outputTitle").textContent = file.name;
  const link = $("outputDownload"); link.href = url; link.download = file.name;
  status.textContent = "Loading preview…"; status.hidden = false;
  if (!outputDialog.open) outputDialog.showModal();
  try {
    const response = await fetch(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
    if (!response.ok) throw new Error("This file is no longer available.");
    if (Number(response.headers.get("content-length")) > limit) throw new Error("This file is too large to preview.");
    const blob = await response.blob();
    if (blob.size > limit) throw new Error("This file is too large to preview.");
    if (previewRequest !== controller) return;
    if (mime === "text/plain") {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await blob.arrayBuffer());
      if (previewRequest !== controller) return;
      const pre = textElement("pre", text || "Empty file"); pre.tabIndex = 0;
      body.appendChild(pre);
    } else if (mime === "application/pdf") {
      if (await blob.slice(0, 5).text() !== "%PDF-") throw new Error("This file is not a readable PDF.");
      if (previewRequest !== controller) return;
      previewUrl = URL.createObjectURL(blob.slice(0, blob.size, mime));
      const frame = document.createElement("iframe"); frame.title = file.name; frame.src = previewUrl;
      body.appendChild(frame);
    } else {
      previewUrl = URL.createObjectURL(blob.slice(0, blob.size, mime));
      const img = document.createElement("img"); img.alt = file.name; img.src = previewUrl;
      await img.decode();
      if (previewRequest !== controller) return;
      body.appendChild(img);
    }
    status.hidden = true;
  } catch (err) {
    if (previewRequest === controller) status.textContent = err.name === "Error" && err.message.startsWith("This file") ? err.message : "The preview could not be loaded. You can still try downloading the file.";
  }
}
