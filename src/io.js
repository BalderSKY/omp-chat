/* io.js — plane C: the only place that talks to the network, disk-backed APIs
 * or browser storage.
 *
 * Contract: every call resolves to { ok, data, error } and never throws. Callers
 * used to face two error protocols at once (some methods threw, one returned
 * {status}); this file collapses them into one so the kernel never sees a
 * rejected promise.
 */

async function call(url, init) {
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    return { ok: false, status: 0, error: String(e.message || e) };
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    return { ok: false, status: res.status, error: body?.error || `HTTP ${res.status}`, data: body };
  }
  return { ok: true, status: res.status, data: body };
}

const send = (url, method, payload) =>
  call(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

/* ── notes ─────────────────────────────────────────────────────── */

export const api = {
  notebooks: () => call("/api/notebooks"),
  createNotebook: (name) => send("/api/notebooks", "POST", { name }),
  createNote: (nbId, title) => send(`/api/notebooks/${nbId}/notes`, "POST", { title }),
  readNote: (nbId, noteId) => call(`/api/notes/${nbId}/${noteId}`),
  writeNote: (nbId, noteId, content, baseMtime) =>
    send(`/api/notes/${nbId}/${noteId}`, "PUT", { content, baseMtime }),
  deleteNote: (nbId, noteId) => send(`/api/notes/${nbId}/${noteId}`, "DELETE", {}),
  listSources: (nbId, noteId) => call(`/api/notes/${nbId}/${noteId}/sources`),
  addSource: (nbId, noteId, payload) => send(`/api/notes/${nbId}/${noteId}/sources`, "POST", payload),
  deleteSource: (nbId, noteId, srcId) => send(`/api/sources/${nbId}/${noteId}/${srcId}`, "DELETE", {}),
};

/* ── browser storage ───────────────────────────────────────────────
   Both readers tolerate corrupt JSON: a half-written localStorage value must not
   take the whole app down on boot. */

export function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* quota or private mode: preferences simply will not persist */
  }
}

export const PINNED_KEY = "chat.pinned";
export const SETTINGS_KEY = "chat.settings";
export const MODEL_KEY = "omp-chat-model";
