// Settings → App updates: asks the server to run the host-side updater and follows its progress.
import { appUpdates } from "./config.js";
import { $ } from "./util.js";

const button = $("updateJammy"), status = $("updateStatus");
const progress = { pulling: "Checking for a newer image…", restarting: "Restarting Jammy…" };
$("updateSettings").hidden = !appUpdates;

function show(text, error = false) {
  if (status.textContent !== text) status.textContent = text;
  status.classList.toggle("err", error);
}

async function request(method) {
  const response = await fetch("/api/update", {
    method, headers: { "X-Jammy-Update": "1" }, mode: "same-origin", cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("Updater unavailable");
  return response.text();
}

button.onclick = async () => {
  if (button.dataset.reload) { location.reload(); return; }
  button.disabled = true;
  show(progress.pulling);
  try {
    let state = await request("POST");
    const deadline = Date.now() + 9 * 60 * 1000;
    if (progress[state]) show(progress[state]);
    while (progress[state] && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      try {
        state = await request("GET");
        if (progress[state]) show(progress[state]);
      } catch {
        show("Waiting for Jammy to reconnect…");
      }
    }
    if (state === "updated") {
      show("Update installed. Reload to use the new version.");
      button.dataset.reload = "1";
      button.textContent = "Reload Jammy";
    } else if (state === "current") {
      show("Jammy is already up to date.");
    } else if (state === "restored") {
      show("The new image could not start. Jammy restored the previous version.", true);
    } else {
      show("Could not complete the update. Check the updater logs on the Docker host.", true);
    }
  } catch {
    show("Could not reach the updater. Check that it’s running on the Docker host.", true);
  } finally {
    button.disabled = false;
  }
};
