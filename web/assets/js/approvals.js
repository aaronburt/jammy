// Tool approval cards in a live reply.
import { renderHistory } from "./history.js";
import { updateLive } from "./render.js";
import { activeReply, replies } from "./state.js";
import { state } from "./state.js";

export const approvalKey = (event) => event.id + ":" + (event.generation ?? "");
export function renderApprovals(box, m, pending) {
  box.hidden = !pending.size;
  for (const card of [...box.children]) if (!pending.has(card.dataset.approval)) card.remove();
  const shown = new Map([...box.children].map((card) => [card.dataset.approval, card]));
  for (const [key, request] of pending) {
    let card = shown.get(key);
    if (!card) {
      card = document.createElement("section");
      card.className = "approval-card";
      card.dataset.approval = key;
      card.setAttribute("aria-label", "Tool approval");
      card.innerHTML = '<h3>Approve this tool action?</h3><pre></pre><div class="question-options"><button type="button" class="btn" data-choice="once">Approve once</button><button type="button" class="btn" data-choice="deny">Deny</button></div><p class="approval-error" role="status" hidden></p>';
      const details = [request.command, request.description].filter(Boolean);
      card.querySelector("pre").textContent = details.join("\n");
      for (const button of card.querySelectorAll("button")) {
        button.onclick = () => decideApproval(m, key, button.dataset.choice);
      }
      box.appendChild(card);
    }
    for (const button of card.querySelectorAll("button")) button.disabled = !!request.sending;
    const error = card.querySelector(".approval-error");
    if (error.textContent !== (request.error || "")) error.textContent = request.error || "";
    error.hidden = !request.error;
  }
}

async function decideApproval(m, key, choice) {
  const info = activeReply(), request = info?.approvals.get(key);
  if (info?.msgId !== m.id || !request || request.sending) return;
  request.sending = true;
  delete request.error;
  if (state.activeId === info.convId) updateLive(m);
  try {
    const res = await fetch("/api/reply/approval", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Jammy-Reply": m.reply },
      body: JSON.stringify({ id: request.id, generation: request.generation, choice }),
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok || res.status === 410) info.approvals.delete(key);
    else request.error = res.status === 409 ? "This action may already have been answered." : "Couldn’t send your decision. Try again.";
  } catch {
    request.error = "Couldn’t reach Jammy. Try again.";
  } finally {
    request.sending = false;
    if (replies.get(info.convId) === info) {
      if (!info.approvals.has(key)) renderHistory();
      if (state.activeId === info.convId) updateLive(m);
    }
  }
}
