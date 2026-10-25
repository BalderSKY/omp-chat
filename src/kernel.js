/* kernel.js — plane A: pure state and derivations.
 *
 * Hard rule: nothing in this file may touch `document`, `window`, `fetch`,
 * `localStorage`, or any timer. It must run in bare node for tests. If you need
 * a side effect, that belongs in io.js and must be triggered by effects().
 */

const DAY = 86_400_000;

/* Age buckets are cumulative, so the bounds can only move in one direction.
   Written as a table so a boundary change is one edit, not four. */
export const BUCKETS = [
  { id: "today", label: "今天", maxAge: DAY },
  { id: "yesterday", label: "昨天", maxAge: 2 * DAY },
  { id: "older", label: "更早", maxAge: Infinity },
];

/* Bucket a timestamp by age. `now` is injected so this stays pure and testable;
   callers pass Date.now() once per render instead of once per comparison. */
export function bucketOf(updatedAt, now) {
  const age = now - updatedAt;
  return BUCKETS.find((b) => age < b.maxAge) ?? BUCKETS[BUCKETS.length - 1];
}

export function initialState() {
  return {
    entities: {
      threads: new Map(),
      notebooks: new Map(),
      notes: new Map(),
      sources: new Map(),
    },
    ui: {
      currentThread: null,
      // Only the note id is stored; its notebook is looked up in entities.notes.
      // Keeping a second field in sync by hand was the bug this removes.
      currentNote: null,
      noteMode: "edit",       // "edit" | "preview"
      filter: "",
      panels: { sidebar: true, noteBody: false },
    },
    prefs: {},
  };
}

/* ── derived values: always computed, never stored ────────────────
   Everything below is a pure read of state. If a value can disagree with the
   state it was derived from, it is a bug waiting to happen — so it is not
   stored at all. */

export const noteOf = (state, id) => (id ? state.entities.notes.get(id) ?? null : null);
export const notebookOfNote = (state, noteId) => {
  const note = noteOf(state, noteId);
  return note ? state.entities.notebooks.get(note.nbId) ?? null : null;
};
export const threadsOf = (state, q = "") => {
  const needle = q.trim().toLowerCase();
  const all = [...state.entities.threads.values()];
  return needle ? all.filter((t) => t.title.toLowerCase().includes(needle)) : all;
};
export const isPinned = (state, threadId) => !!state.entities.threads.get(threadId)?.pinned;

/* Group threads for the sidebar: pinned first, then by age. Returns sections in
   render order, empty ones already dropped — the caller just walks the list. */
export function threadSections(state, now) {
  const shown = threadsOf(state, state.ui.filter);
  const pinned = shown.filter((t) => t.pinned);
  const rest = shown.filter((t) => !t.pinned);

  const sections = [];
  if (pinned.length) sections.push({ label: "置顶", items: pinned });

  for (const bucket of BUCKETS) {
    const items = rest.filter((t) => bucketOf(t.updatedAt, now).id === bucket.id);
    if (items.length) sections.push({ label: bucket.label, items });
  }
  return sections;
}

/* ── the reducer: (state, action) -> state' ───────────────────────
   Pure. Returns a new state object; never mutates the input. */

const replaceMap = (map, id, next) => {
  const copy = new Map(map);
  if (next === null) copy.delete(id);
  else copy.set(id, next);
  return copy;
};

export function reduce(state, action) {
  switch (action.type) {
    case "threads/load": {
      const threads = new Map();
      for (const t of action.threads) threads.set(t.id, { ...t, pinned: !!t.pinned });
      return { ...state, entities: { ...state.entities, threads } };
    }
    case "thread/open":
      return { ...state, ui: { ...state.ui, currentThread: action.id } };
    case "thread/pin": {
      const t = state.entities.threads.get(action.id);
      if (!t) return state;
      return {
        ...state,
        entities: {
          ...state.entities,
          threads: replaceMap(state.entities.threads, action.id, { ...t, pinned: !t.pinned }),
        },
      };
    }
    case "thread/remove":
      return {
        ...state,
        entities: { ...state.entities, threads: replaceMap(state.entities.threads, action.id, null) },
        ui: state.ui.currentThread === action.id ? { ...state.ui, currentThread: null } : state.ui,
      };

    case "notebooks/load": {
      const notebooks = new Map();
      for (const nb of action.notebooks) {
        const prev = state.entities.notebooks.get(nb.id);
        notebooks.set(nb.id, { id: nb.id, name: nb.name, collapsed: prev?.collapsed ?? false });
      }
      const notes = new Map();
      for (const nb of action.notebooks) {
        for (const n of nb.notes) notes.set(n.id, { ...n, nbId: nb.id });
      }
      return { ...state, entities: { ...state.entities, notebooks, notes } };
    }
    case "notebook/collapse": {
      const nb = state.entities.notebooks.get(action.id);
      if (!nb) return state;
      return {
        ...state,
        entities: {
          ...state.entities,
          notebooks: replaceMap(state.entities.notebooks, action.id, { ...nb, collapsed: !nb.collapsed }),
        },
      };
    }
    case "note/open":
      return {
        ...state,
        ui: { ...state.ui, currentNote: action.id, noteMode: "edit", panels: { ...state.ui.panels, noteBody: true } },
      };
    case "note/close":
      return {
        ...state,
        ui: { ...state.ui, currentNote: null, noteMode: "edit", panels: { ...state.ui.panels, noteBody: false } },
      };
    case "note/mode":
      return { ...state, ui: { ...state.ui, noteMode: action.mode } };
    case "note/title": {
      const note = state.entities.notes.get(action.id);
      if (!note) return state;
      return { ...state, entities: { ...state.entities, notes: replaceMap(state.entities.notes, action.id, { ...note, title: action.title }) } };
    }

    case "sources/load": {
      const sources = new Map(state.entities.sources);
      for (const [noteId, list] of Object.entries(action.byNote)) {
        for (const s of list) sources.set(s.id, { ...s, noteId });
      }
      // Drop entries for notes that are no longer loaded so the map cannot grow
      // forever across note switches.
      for (const [id, s] of sources) if (!action.byNote[s.noteId]) sources.delete(id);
      return { ...state, entities: { ...state.entities, sources } };
    }
    case "sources/remove": {
      const sources = new Map(state.entities.sources);
      sources.delete(action.id);
      return { ...state, entities: { ...state.entities, sources } };
    }

    case "ui/filter":
      return { ...state, ui: { ...state.ui, filter: action.value } };
    case "ui/panel": {
      if (!(action.panel in state.ui.panels)) return state;
      return { ...state, ui: { ...state.ui, panels: { ...state.ui.panels, [action.panel]: action.open } } };
    }
    case "prefs/load":
    case "prefs/set":
      return { ...state, prefs: action.type === "prefs/load" ? { ...action.prefs } : { ...state.prefs, [action.key]: action.value } };

    default:
      return state;
  }
}
