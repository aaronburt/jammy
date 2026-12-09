// Browser storage: settings in localStorage, chats and attachments in IndexedDB, and the warning shown when saving fails.
import { $ } from "./util.js";

// Settings and other small values live in localStorage. Chats and attachments live in IndexedDB, which has far more room.
let storageWarning = "";
export function storageFailed(message) {
  if (storageWarning) return;
  storageWarning = message;
  renderStorageWarning();
}
function renderStorageWarning() {
  const slot = $("bannerSlot"); slot.replaceChildren();
  if (!storageWarning) return;
  const box = document.createElement("div"); box.className = "banner"; box.setAttribute("role", "alert");
  const text = document.createElement("span"); const title = document.createElement("b"); title.textContent = "Not saved. ";
  text.append(title, storageWarning);
  const close = document.createElement("button"); close.type = "button"; close.textContent = "✕"; close.setAttribute("aria-label", "Dismiss");
  close.onclick = () => { storageWarning = ""; renderStorageWarning(); };
  box.append(text, close); slot.append(box);
}
export const store = {
  get(k, d) { try { const v = localStorage.getItem("jammy:" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) {
    try { localStorage.setItem("jammy:" + k, JSON.stringify(v)); }
    catch { storageFailed("This browser's storage is full or turned off, so some changes weren't saved."); }
  },
};
let jammyDb;
function openDb() {
  return jammyDb ||= new Promise((resolve, reject) => {
    const request = indexedDB.open("jammy-attachments", 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("files")) db.createObjectStore("files");
      if (!db.objectStoreNames.contains("state")) db.createObjectStore("state");
    };
    request.onsuccess = () => { const db = request.result; db.onversionchange = () => db.close(); resolve(db); };
    request.onerror = () => reject(request.error || new Error("Jammy couldn't open storage in this browser."));
    request.onblocked = () => reject(new Error("Another Jammy tab is using an older version of this page. Reload it."));
  }).catch((err) => { jammyDb = null; throw err; });
}
export async function idb(storeName, mode, useStore) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    tx.onabort = () => reject(tx.error || new Error("The browser cancelled a storage request."));
    const requests = [].concat(useStore(tx.objectStore(storeName)));
    tx.oncomplete = () => resolve(requests.map((request) => request.result));
  });
}
// Chats are stored as one JSON string, so anything that isn't plain data is dropped exactly as before.
export let chatStorage = "idb";
export async function loadChats() {
  try {
    const [saved] = await idb("state", "readonly", (s) => s.get("convs"));
    if (typeof saved === "string") return JSON.parse(saved);
    const legacy = localStorage.getItem("jammy:convs");
    if (legacy) await idb("state", "readwrite", (s) => s.put(legacy, "convs"));
    localStorage.removeItem("jammy:convs");
    return legacy ? JSON.parse(legacy) : [];
  } catch {
    chatStorage = "local";
    return store.get("convs", []);
  }
}
export function writeChats(list) {
  const json = JSON.stringify(list);
  if (chatStorage === "local") {
    try { localStorage.setItem("jammy:convs", json); return Promise.resolve(); }
    catch (err) { return Promise.reject(err); }
  }
  return idb("state", "readwrite", (s) => s.put(json, "convs"));
}
