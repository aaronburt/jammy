// Entry point. Imports every module, then loads chats and starts the app.
import "./util.js";
import "./dom.js";
import "./config.js";
import "./storage.js";
import "./state.js";
import "./markdown.js";
import "./presence.js";
import "./scroll.js";
import "./hermes.js";
import "./outputs.js";
import "./approvals.js";
import "./messages.js";
import "./followups.js";
import "./greetings.js";
import "./render.js";
import "./history.js";
import "./chats.js";
import "./composer.js";
import "./drafts.js";
import "./mentions.js";
import "./reply.js";
import "./stream.js";
import "./settings.js";
import "./resync.js";
import "./handoff.js";
import "./tools.js";
import "./updates.js";
import { drafts, loadDraft, restoreDraftRefs, saveDrafts, savedDrafts, sweepUploads } from "./drafts.js";
import { handoffToken, openFromLocation } from "./handoff.js";
import { loadRemote } from "./hermes.js";
import { renderAll } from "./render.js";
import { run } from "./reply.js";
import { chatStorage, loadChats, storageFailed } from "./storage.js";
import { state } from "./state.js";

state.convs = await loadChats();
if (chatStorage === "local") storageFailed("This browser blocked IndexedDB, so chats are kept in the smaller localStorage instead.");
state.convs.forEach((c) => c.messages.forEach((m) => { delete m.waiting; }));
if (!savedDrafts) saveDrafts();
drafts.forEach(restoreDraftRefs);
if (handoffToken()) { loadDraft(); renderAll(); }
openFromLocation();
loadRemote();
for (const c of state.convs) {
  const last = c.messages.at(-1);
  if (last?.reply) run(c, last);
}
setTimeout(sweepUploads, 10000);
