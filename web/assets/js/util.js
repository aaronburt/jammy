// Small helpers shared by every module.
export const $ = (id) => document.getElementById(id);

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
export const privateKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
export const isPrivateKey = (id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
export const contextKeep = (value) => Number.isFinite(value) ? Math.max(4, Math.min(60, Math.round(value))) : 20;
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const secs = (ms) => (ms < 950 ? "<1s" : ms < 59500 ? (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + "s" : Math.floor(ms / 60000) + "m " + Math.round((ms % 60000) / 1000) + "s");
export const isPhone = () => matchMedia("(max-width: 760px)").matches;
