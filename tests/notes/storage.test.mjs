import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// This file lives at tests/notes/, so the repo root is two levels up.
const ROOT = resolve(import.meta.dirname, "../..");
const SERVER = resolve(ROOT, "src/server.mjs");

/* Notes are addressed through HTTP rather than imported: the point of these
   cases is the path the server actually binds, and that is decided at import
   time from the environment, so a fresh process per case is the only honest
   way to observe it. No port collision risk: the OS picks a free one. */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The server logs the port it was given, so `PORT=0` would advertise ":0".
// Ask the OS for a free one first, then hand that exact number over.
async function freePort() {
  const { createServer } = await import("node:net");
  return new Promise((res, rej) => {
    const s = createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

async function boot(env) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, ...env, PORT: String(port), OMP_CHAT_AGENT: process.execPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => { err += d; });
  await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`server did not start: ${out}${err}`)), 15_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      out += d;
      if (out.includes(`:${port}/`)) { clearTimeout(timer); res(); }
    });
    // Both streams are reported: a server that dies before printing its banner
    // says why on stderr, and a message that hides it turns every boot failure
    // into the same useless "exited 1".
    child.on("exit", (code) => { clearTimeout(timer); rej(new Error(`server exited ${code}: ${out}${err}`)); });
  });
  return {
    port,
    // Killing and deleting are separate on purpose: one case reboots against
    // the same data dir, so cleanup cannot be tied to process teardown.
    stop: () => new Promise((res) => {
      if (child.exitCode !== null) return res();
      child.once("exit", res);
      child.kill();
    }),
  };
}

const getJSON = async (port, path) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: await res.json() };
};

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "omp-notes-"));
  const data = join(base, "data");
  const cwd = join(base, "work");
  mkdirSync(data, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { base, data, cwd };
}

test("notes live in the data dir, not the launch dir", async () => {
  const fx = fixture();
  const srv = await boot({ OMP_CHAT_DATA: fx.data, OMP_CHAT_CWD: fx.cwd });
  try {
    const { body } = await getJSON(srv.port, "/api/notebooks");
    assert.deepEqual(body.notebooks, []);
    assert.ok(existsSync(join(fx.data, "notes", "notebooks.json")), "index should be created under OMP_CHAT_DATA");
    assert.ok(!existsSync(join(fx.cwd, ".notes")), "launch dir must stay untouched");
  } finally { await srv.stop(); rmSync(fx.base, { recursive: true, force: true }); }
});

test("the same notebooks are visible from any launch dir", async () => {
  const first = fixture();
  const a = await boot({ OMP_CHAT_DATA: first.data, OMP_CHAT_CWD: first.cwd });
  let created;
  try {
    const res = await fetch(`http://127.0.0.1:${a.port}/api/notebooks`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "共享笔记本" }),
    });
    created = await res.json();
  } finally { await a.stop(); }

  const other = fixture();
  const b = await boot({ OMP_CHAT_DATA: first.data, OMP_CHAT_CWD: other.cwd });
  try {
    const { body } = await getJSON(b.port, "/api/notebooks");
    assert.deepEqual(body.notebooks.map((n) => n.name), ["共享笔记本"]);
    assert.equal(body.notebooks[0].id, created.id);
  } finally {
    await b.stop();
    rmSync(first.base, { recursive: true, force: true });
    rmSync(other.base, { recursive: true, force: true });
  }
});

test("a legacy .notes directory is copied forward and left in place", async () => {
  const fx = fixture();
  const legacy = join(fx.cwd, ".notes");
  mkdirSync(join(legacy, "nb_legacy"), { recursive: true });
  writeFileSync(join(legacy, "nb_legacy", "note_a.md"), "# 旧标题\n\n正文\n", "utf8");
  writeFileSync(join(legacy, "notebooks.json"), JSON.stringify({
    version: 1,
    notebooks: [{ id: "nb_legacy", name: "迁移", createdAt: "2026-01-01T00:00:00.000Z",
      notes: [{ id: "note_a", title: "旧标题", updatedAt: "2026-01-01T00:00:00.000Z" }] }],
  }), "utf8");

  const srv = await boot({ OMP_CHAT_DATA: fx.data, OMP_CHAT_CWD: fx.cwd });
  try {
    const { body } = await getJSON(srv.port, "/api/notebooks");
    assert.deepEqual(body.notebooks.map((n) => n.name), ["迁移"]);
    const note = await getJSON(srv.port, "/api/notes/nb_legacy/note_a");
    assert.equal(note.status, 200);
    assert.equal(note.body.content, "# 旧标题\n\n正文\n");
    assert.ok(note.body.path.startsWith(join(fx.data, "notes")), "note must resolve under the data dir");
    assert.ok(existsSync(join(legacy, "nb_legacy", "note_a.md")), "legacy copy must survive adoption");
  } finally { await srv.stop(); rmSync(fx.base, { recursive: true, force: true }); }
});

test("an existing data-dir index is never overwritten by a legacy one", async () => {
  const fx = fixture();
  const notes = join(fx.data, "notes");
  mkdirSync(notes, { recursive: true });
  writeFileSync(join(notes, "notebooks.json"), JSON.stringify({ version: 1, notebooks: [] }), "utf8");
  mkdirSync(join(fx.cwd, ".notes"), { recursive: true });
  writeFileSync(join(fx.cwd, ".notes", "notebooks.json"), JSON.stringify({
    version: 1, notebooks: [{ id: "nb_old", name: "旧", createdAt: "2026-01-01T00:00:00.000Z", notes: [] }],
  }), "utf8");

  const srv = await boot({ OMP_CHAT_DATA: fx.data, OMP_CHAT_CWD: fx.cwd });
  try {
    const { body } = await getJSON(srv.port, "/api/notebooks");
    assert.deepEqual(body.notebooks, []);
    assert.equal(JSON.parse(readFileSync(join(notes, "notebooks.json"), "utf8")).notebooks.length, 0);
  } finally { await srv.stop(); rmSync(fx.base, { recursive: true, force: true }); }
});
