// The jar's expression and eyes.
import { jam } from "./config.js";
import { $ } from "./util.js";

$("homeBtn").innerHTML = jam();
const MOODCLS = ["think", "tool", "write", "err"];
export function setJam(el, cls) { if (!el) return; el.classList.remove(...MOODCLS); if (cls) el.classList.add(cls); }
export function setPresence(cls) { setJam($("homeBtn").firstChild, cls); }
document.addEventListener("pointermove", (e) => {
  const j = document.querySelector(".pedestal .jam"); if (!j || j.classList.contains("think")) return;
  const r = j.getBoundingClientRect(); const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height * .6);
  const d = Math.hypot(dx, dy) || 1; const k = Math.min(1, d / 180) * 1.4;
  j.querySelector(".pupils").style.transform = `translate(${(dx / d) * k}px, ${(dy / d) * k}px)`;
});
