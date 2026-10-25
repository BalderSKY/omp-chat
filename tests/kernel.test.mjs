import { initialState, reduce, bucketOf, threadSections, noteOf, notebookOfNote } from "../src/kernel.js";
import assert from "node:assert";

const DAY = 86400000, now = 1_000 * DAY;

// bucket boundaries — cumulative, so the first matching bound wins
assert.equal(bucketOf(now - 1000, now).id, "today");
assert.equal(bucketOf(now - DAY - 1, now).id, "yesterday");
assert.equal(bucketOf(now - 2 * DAY - 1, now).id, "older");

let s = initialState();
s = reduce(s, { type: "threads/load", threads: [
  { id: "a", title: "今天聊的", updatedAt: now - 1000 },
  { id: "b", title: "昨天的", updatedAt: now - DAY - 1000 },
  { id: "c", title: "很久以前", updatedAt: now - 5 * DAY },
]});
let secs = threadSections(s, now);
assert.deepEqual(secs.map((x) => x.label), ["今天", "昨天", "更早"]);

// pin lifts a thread into its own leading section
s = reduce(s, { type: "thread/pin", id: "c" });
secs = threadSections(s, now);
assert.equal(secs[0].label, "置顶");
assert.deepEqual(secs[0].items.map((t) => t.id), ["c"]);
assert.equal(secs.length, 3);

// filter narrows before grouping
s = reduce(s, { type: "ui/filter", value: "昨天" });
assert.deepEqual(threadSections(s, now).flatMap((x) => x.items).map((t) => t.id), ["b"]);
s = reduce(s, { type: "ui/filter", value: "" });

// notebook membership is derived from the note, never stored twice
s = reduce(s, { type: "notebooks/load", notebooks: [
  { id: "nb1", name: "逆向", notes: [{ id: "n1", title: "Unicorn" }] },
  { id: "nb2", name: "架构", notes: [{ id: "n2", title: "分层" }] },
]});
assert.equal(noteOf(s, "n1").nbId, "nb1");
assert.equal(notebookOfNote(s, "n1").name, "逆向");

// opening a note also reveals the pane
s = reduce(s, { type: "note/open", id: "n2" });
assert.equal(s.ui.currentNote, "n2");
assert.equal(s.ui.panels.noteBody, true);

// switching notes resets preview mode — the stale-mode bug
s = reduce(s, { type: "note/mode", mode: "preview" });
s = reduce(s, { type: "note/open", id: "n1" });
assert.equal(s.ui.noteMode, "edit");

s = reduce(s, { type: "note/close" });
assert.equal(s.ui.currentNote, null);
assert.equal(s.ui.panels.noteBody, false);

// collapse is per-notebook
s = reduce(s, { type: "notebook/collapse", id: "nb1" });
assert.equal(s.entities.notebooks.get("nb1").collapsed, true);
assert.equal(s.entities.notebooks.get("nb2").collapsed, false);
const flipped = s.entities.notebooks.get("nb1").collapsed;
s = reduce(s, { type: "notebook/collapse", id: "nb1" });
assert.equal(s.entities.notebooks.get("nb1").collapsed, !flipped);

// unknown actions are a no-op returning the same object
assert.equal(reduce(s, { type: "nope" }), s);

// stale sources are pruned when another note's sources load
s = reduce(s, { type: "sources/load", byNote: { n1: [{ id: "s1", kind: "web" }] } });
assert.equal(s.entities.sources.size, 1);
s = reduce(s, { type: "sources/load", byNote: { n2: [{ id: "s2", kind: "paste" }] } });
assert.equal(s.entities.sources.size, 1);
assert.ok(s.entities.sources.has("s2"));

// density stays one value; two booleans could disagree
s = reduce(s, { type: "prefs/set", key: "density", value: "loose" });
assert.equal(s.prefs.density, "loose");

// remove clears selection only for the removed thread
s = reduce(s, { type: "thread/open", id: "a" });
s = reduce(s, { type: "thread/remove", id: "a" });
assert.equal(s.ui.currentThread, null);
assert.equal(s.entities.threads.has("a"), false);

console.log("kernel: all assertions passed");
