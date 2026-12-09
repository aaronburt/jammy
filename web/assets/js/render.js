// Rendering the open chat and the app chrome.
import { updateSend } from "./composer.js";
import { PROFILES, nativeGoals } from "./config.js";
import { renderEmpty } from "./greetings.js";
import { remoteNote, renderHistory } from "./history.js";
import { fillBot, msgEl } from "./messages.js";
import { setPresence } from "./presence.js";
import { renderQueue } from "./reply.js";
import { column, scrollDown, scroller } from "./scroll.js";
import { app } from "./settings.js";
import { active, activeReply, settings, ui } from "./state.js";
import { $ } from "./util.js";
import { state } from "./state.js";

export function renderChat() {
  const c = active(); const rv = !!(c && c.remote);
  const top = state.restoredTop ?? scroller.scrollTop;
  const focusedHit = document.activeElement?.classList.contains("search-hit");
  state.restoredTop = undefined;
  $("chatTitle").textContent = c && (c.messages.length || rv) ? c.title : "New chat";
  $("handoffBtn").hidden = !c?.messages.length || !!c.readonly;
  column.classList.toggle("is-empty", !c || (!c.messages.length && !rv));
  if (!c || (!c.messages.length && !rv)) renderEmpty();
  else {
    column.innerHTML = "";
    if (rv) {
      column.appendChild(remoteNote(c));
      if (!c.messages.length) { const e = document.createElement("div"); e.className = "remote-state"; e.textContent = c.loading ? "Loading from Hermes…" : c.failed ? "Couldn't load this session: " + c.failed + "." : "This session has no messages."; column.appendChild(e); }
    }
    c.messages.forEach((m, i) => {
      const element = msgEl(m, i, c);
      column.appendChild(element);
      if (m.id === state.searchHit) {
        element.classList.add("search-hit"); element.tabIndex = -1;
        if (focusedHit) element.focus({ preventScroll: true });
      }
    });
    renderQueue();
  }
  if (!state.stick) scroller.scrollTop = top;
  scrollDown();
}
export function updateLive(m) { const d = column.querySelector(`.msg[data-id="${m.id}"]`); if (d) fillBot(d, m, true); scrollDown(); }

export function renderChrome() {
  const root = document.documentElement;
  root.dataset.flavour = settings.flavour;
  document.querySelectorAll(".flav").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.f === settings.flavour)));
  if (!PROFILES[settings.mood]) settings.mood = "quick";
  document.querySelectorAll(".mood").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.m === settings.mood)));
  if (state.theme === "system") root.removeAttribute("data-theme"); else root.dataset.theme = state.theme;
  $("themeTip").textContent = "Theme: " + state.theme;
  app.classList.toggle("hist-open", ui.hist);
  $("histBtn").setAttribute("aria-pressed", String(ui.hist));
  $("goalsBtn").hidden = !nativeGoals;
}
export function renderAll() { renderChrome(); renderHistory(); renderChat(); updateSend(); if (!activeReply()) setPresence(""); }
