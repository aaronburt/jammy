// The Settings drawer, panels, theme and keyboard shortcuts.
import { stop } from "./composer.js";
import { DEFAULT_PERSONA, toolSafety } from "./config.js";
import { input } from "./dom.js";
import { loadRemote, remote, resetRemote } from "./hermes.js";
import { markReplyRead, open, renderHistory } from "./history.js";
import { outputDialog } from "./outputs.js";
import { renderAll, renderChrome } from "./render.js";
import { lastResync, resyncActive } from "./resync.js";
import { active, activeReply, compactOptions, persist, save, settings, ui } from "./state.js";
import { store } from "./storage.js";
import { $, contextKeep, isPhone } from "./util.js";
import { state } from "./state.js";

export const drawer = $("drawer"), scrim = $("scrim"), app = $("app");
function openSettings() {
  $("toolSafetyStatus").hidden = !toolSafety;
  $("sModel").value = settings.model; $("sName").value = settings.name;
  $("sPersona").checked = settings.persona; $("sGreet").checked = settings.aiGreet; $("sFollow").checked = settings.aiFollow; $("sThink").value = settings.thinkView || "auto"; $("sKeep").checked = settings.keepInHermes !== false; $("sShow").checked = settings.showHermes !== false; $("sPrompt").value = settings.prompt;
  const c = active(), compact = compactOptions(c);
  $("sCompact").checked = compact.enabled; $("sCompactKeep").value = compact.keep;
  $("compactScope").textContent = c && !c.readonly ? "Applies to this chat." : "Default for Jammy chats without their own setting.";
  $("compactTailField").hidden = !compact.enabled;
  $("testOut").hidden = true; drawer.hidden = false; scrim.hidden = false; closeNav(true);
}
function closeSettings() { drawer.hidden = true; syncScrim(); }
const readForm = () => ({ model: $("sModel").value.trim() || "hermes-agent", name: $("sName").value.trim(), persona: $("sPersona").checked, aiGreet: $("sGreet").checked, aiFollow: $("sFollow").checked, thinkView: $("sThink").value, keepInHermes: $("sKeep").checked, showHermes: $("sShow").checked, prompt: $("sPrompt").value || DEFAULT_PERSONA });
$("openSettings").onclick = openSettings;
$("closeSettings").onclick = closeSettings; $("cancelSettings").onclick = closeSettings;
$("sCompact").onchange = () => { $("compactTailField").hidden = !$("sCompact").checked; };
$("saveSettings").onclick = () => {
  const f = readForm(), c = active(), before = compactOptions(c);
  const compact = { enabled: $("sCompact").checked, keep: contextKeep($("sCompactKeep").valueAsNumber) };
  if (compact.enabled !== before.enabled || compact.keep !== before.keep) {
    if (c && !c.readonly) { c.compaction = compact; c.updated = Date.now(); save(); }
    else { settings.autoCompact = compact.enabled; settings.compactKeep = compact.keep; }
  }
  Object.assign(settings, f); persist(); closeSettings(); state.sidOff = false; resetRemote(); renderAll(); loadRemote();
};
$("testBtn").onclick = async () => {
  const out = $("testOut"); out.hidden = false; out.className = "test-out"; out.textContent = "Checking…";
  try {
    const r = await fetch("/v1/models");
    if (r.ok) { let names = ""; try { names = ((await r.json()).data || []).map((m) => m.id).join(", "); } catch {} out.className = "test-out ok"; out.textContent = "Connected." + (names ? " Models: " + names : ""); }
    else { out.className = "test-out err"; out.textContent = r.status === 401 ? "Reached Hermes, but it rejected the server's key (401). Check HERMES_API_KEY." : `Reached Hermes, but it returned ${r.status}.`; }
  } catch { out.className = "test-out err"; out.textContent = "Couldn't reach the Jammy server."; }
};

function syncScrim() { scrim.hidden = drawer.hidden && !app.classList.contains("nav-open"); }
export function closeNav(keepScrim) { app.classList.remove("nav-open"); if (!keepScrim) syncScrim(); }
$("histBtn").onclick = () => {
  const stale = () => { if (Date.now() - remote.at > 20000) loadRemote(); };
  if (isPhone()) { app.classList.toggle("nav-open"); syncScrim(); renderChrome(); if (app.classList.contains("nav-open")) stale(); return; }
  ui.hist = !ui.hist; store.set("ui", ui); renderChrome(); if (ui.hist) { setTimeout(() => $("search").focus(), 220); stale(); }
};
$("hfilter").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; ui.hfilter = b.dataset.f; store.set("ui", ui); renderHistory(); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (markReplyRead(active())) { save(); renderHistory(); }
  if (Date.now() - remote.at > 60000) loadRemote();
  if (Date.now() - lastResync > 30000) resyncActive();
});
scrim.onclick = () => { closeSettings(); closeNav(); syncScrim(); };
$("homeBtn").onclick = () => { open(null); closeNav(); input.focus(); };
$("search").addEventListener("input", (e) => { state.query = e.target.value; renderHistory(); });
$("moods").addEventListener("click", (e) => { const b = e.target.closest(".mood"); if (!b) return; settings.mood = b.dataset.m; persist(); renderChrome(); input.focus(); });
$("themeBtn").onclick = () => { state.theme = { system: "light", light: "dark", dark: "system" }[state.theme]; store.set("theme", state.theme); renderChrome(); };
addEventListener("resize", () => { renderChrome(); syncScrim(); });
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if ($("workDialog").open || $("handoffDialog").open || outputDialog.open) return;
  if (!drawer.hidden || app.classList.contains("nav-open")) { closeSettings(); closeNav(); syncScrim(); }
  else stop(activeReply());
});
