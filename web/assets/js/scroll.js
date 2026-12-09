// Scrolling the chat column and the Jump to latest button.
import { $ } from "./util.js";
import { state } from "./state.js";

export const column = $("column"), scroller = $("scroll"), jumpLatest = $("jumpLatest");
export const scrollPositions = new Map();
const nearLatest = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
export const updateJump = () => { jumpLatest.hidden = column.classList.contains("is-empty") || nearLatest(); };
scroller.addEventListener("scroll", () => { state.stick = nearLatest(); updateJump(); });
export function scrollDown(force = false) {
  if (force) state.stick = true;
  if (state.stick) scroller.scrollTop = scroller.scrollHeight;
  updateJump();
}
jumpLatest.onclick = () => {
  state.searchHit = ""; column.querySelector(".search-hit")?.classList.remove("search-hit");
  scrollDown(true); scroller.focus({ preventScroll: true });
};
