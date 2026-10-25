// omp-chat: a plain LLM chat window — sidebars, threads, model groups.
//
//   node server.mjs
//   PORT=9000 OMP_CHAT_CWD=~/notes node server.mjs
//
// This is NOT an agent console. It runs `omp` under an isolated profile with
// tools switched off, so the model answers like a plain chat assistant instead
// of reaching for bash/read/edit. That is deliberate: the point is a thinking
// partner for working through ideas, not an IDE.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFile, writeFile, mkdir, readdir, rename, unlink, stat, rm, cp } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const OMP_CWD = resolve(process.env.OMP_CHAT_CWD || process.cwd());
const AGENT_CMD = process.env.OMP_CHAT_AGENT || "omp";
const READ_ONLY = process.env.OMP_CHAT_READ_ONLY === "1";

// File tools are the point of choosing a workspace; --no-tools is the pure-chat
// mode. Writing and shelling out stay denied either way: this is a chat window
// that can look at your files, not an agent that edits them.
// web_search is a read-only look at the live web: same trust level as reading
// a file, so it belongs in the default toolset.
const READ_TOOLS = process.env.OMP_CHAT_TOOLS || "read,grep,glob,web_search";

// An isolated omp profile keeps the coding-agent rules out of the transcript.
// Without this the global ~/.omp/agent/AGENTS.md + RULES.md leak in and the
// model answers as "the main-controller session" instead of as a chat partner.
const PROFILE = process.env.OMP_CHAT_PROFILE || "chatonly";

const SYSTEM_PROMPT =
  process.env.OMP_CHAT_SYSTEM_PROMPT ||
  (READ_ONLY
    ? [
        "You are a plain conversational assistant.",
        "You have no tools: you cannot read files, run commands, or browse.",
        "Never claim to have done something you cannot do.",
        "Never write your reasoning into the reply; answer directly.",
        "Answer in the user's language. Be concise unless asked to expand.",
      ].join(" ")
    : [
        "You are a plain conversational assistant working with the user on their ideas.",
        "You may read files under the workspace with read/grep/glob, and search the live web with web_search, when it helps.",
        "You cannot write files or run commands, and you must never pretend you did.",
        "If you could not read something, say so plainly instead of guessing.",
        "Never write your reasoning into the reply; answer directly.",
        "Answer in the user's language. Be concise unless asked to expand.",
      ].join(" "));

// A fresh profile has no model roles, so ACP's initial model would be whatever
// sorts first in the catalog. Callers set OMP_CHAT_MODEL to pin a chat default;
// leaving it empty falls back to the first model the profile actually exposes,
// which is the only choice that cannot go stale in someone else's config.
const DEFAULT_MODEL = process.env.OMP_CHAT_MODEL || "";

// Keeps reasoning out of the visible reply where the provider supports it.
const OVERLAY = join(HERE, "chat-overlay.yml");

/* ------------------------------------------------------------------ storage */

const DATA_DIR = process.env.OMP_CHAT_DATA || join(homedir(), ".omp-chat");
const THREADS = join(DATA_DIR, "threads");

await mkdir(THREADS, { recursive: true });

const threadPath = (id) => join(THREADS, `${id}.json`);

async function readThread(id) {
  try {
    return JSON.parse(await readFile(threadPath(id), "utf8"));
  } catch { return null; }
}

// Atomic: write a temp file in the same directory, then rename over the target.
async function writeThread(thread) {
  const tmp = `${threadPath(thread.id)}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(thread));
  await rename(tmp, threadPath(thread.id));
}

async function listThreads() {
  const names = await readdir(THREADS).catch(() => []);
  const out = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const t = await readThread(n.slice(0, -5));
    if (t) out.push({
      id: t.id, title: t.title || "新对话", updatedAt: t.updatedAt || 0,
      messageCount: (t.messages || []).length,
      forkOf: t.forkOf || null,
    });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/* ------------------------------------------------------------------ catalog */

// `omp models --json` carries provider + display name, which ACP's model option
// does not. Selector strings are byte-identical to ACP option values (verified:
// both sets are the same 127 entries), so we join on selector.
async function loadCatalog() {
  return new Promise((resolvePromise) => {
    const p = spawn(AGENT_CMD, ["--profile", PROFILE, "models", "--json"], { cwd: OMP_CWD });
    let out = "";
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (d) => (out += d));
    p.on("error", () => resolvePromise({ models: [] }));
    p.on("exit", () => {
      try {
        resolvePromise({ models: JSON.parse(out).models || [] });
      } catch { resolvePromise({ models: [] }); }
    });
  });
}

// Display names live in models.yml (`name:` under each provider). Read the
// active profile's copy, not the global one: the catalog itself comes from
// `omp --profile X models`, so a global-only lookup labelled every group with
// whatever the default profile happened to call it — mismatched names when the
// profile carries its own models.yml (which is exactly what a sync tool writes).
async function loadProviderNames() {
  const candidates = [
    join(homedir(), ".omp", "profiles", PROFILE, "agent", "models.yml"),
    join(homedir(), ".omp", "agent", "models.yml"),
  ];
  for (const file of candidates) {
    const text = await readFile(file, "utf8").catch(() => null);
    if (!text) continue;
    const names = {};
    let cur = null;
    for (const line of text.split("\n")) {
      const key = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
      if (key) { cur = key[1]; continue; }
      const nm = /^ {4}name:\s*(.+?)\s*$/.exec(line);
      if (nm && cur) { names[cur] = nm[1].replace(/^['"]|['"]$/g, ""); cur = null; }
    }
    if (Object.keys(names).length) return names;
  }
  return {};
}

// Mirrors how `omp models` presents the catalog: grouped by provider, rows show
// the model id (which keeps channel tags like [AN] / [次] / [特价] that `name`
// strips), plus context window and thinking support.
function groupModels(models, providerNames) {
  const groups = new Map();
  for (const m of models) {
    if ((m.kind ?? "chat") !== "chat") continue;
    const id = m.provider || "other";
    if (!groups.has(id)) groups.set(id, { id, name: providerNames[id] || id, models: [] });
    groups.get(id).models.push({
      id: m.selector,
      label: m.id,                        // keeps the channel tag
      base: m.name || m.id,               // tag-stripped, used for grouping
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      reasoning: !!m.reasoning,
      thinking: Array.isArray(m.thinking) ? m.thinking : [],
      images: Array.isArray(m.input) && m.input.includes("image"),
    });
  }
  for (const g of groups.values()) {
    // Same underlying model from several channels stays adjacent.
    g.models.sort((a, b) => a.base.localeCompare(b.base) || a.label.localeCompare(b.label));
    const counts = new Map();
    for (const m of g.models) counts.set(m.base, (counts.get(m.base) || 0) + 1);
    for (const m of g.models) m.sharedBase = counts.get(m.base) > 1;
  }
  return [...groups.values()].sort((a, b) => b.models.length - a.models.length);
}

/* ------------------------------------------------------------------ ACP client */

class ChatAgent {
  constructor() {
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.sessions = new Map();   // sessionId -> handlers
    this.buf = "";
    this.starting = null;
  }

  start() {
    if (this.starting) return this.starting;
    this.starting = new Promise((resolveStart, rejectStart) => {
      const toolArgs = READ_ONLY ? ["--no-tools"] : [`--tools=${READ_TOOLS}`];
      const child = spawn(
        AGENT_CMD,
        ["--profile", PROFILE, "--config", OVERLAY, ...toolArgs,
         "--system-prompt", SYSTEM_PROMPT, "acp"],
        { cwd: OMP_CWD, stdio: ["pipe", "pipe", "pipe"] },
      );
      this.child = child;
      child.on("error", rejectStart);
      child.stdin.on("error", () => {});
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => this.#onData(c));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d) => process.stderr.write(`[omp] ${d}`));
      child.on("exit", (code) => {
        this.child = null;
        this.starting = null;
        for (const { reject } of this.pending.values()) reject(new Error(`omp exited (${code})`));
        this.pending.clear();
        for (const h of this.sessions.values()) h.onExit?.(code);
        this.sessions.clear();
      });
      this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }).then(resolveStart, rejectStart);
    });
    return this.starting;
  }

  #onData(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this.#onMessage(line);
    }
  }

  #onMessage(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }

    if (msg.id !== undefined && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message || JSON.stringify(msg.error))) : p.resolve(msg.result);
      return;
    }
    if (msg.method === "session/update") {
      this.sessions.get(msg.params.sessionId)?.onUpdate?.(msg.params.update);
      return;
    }
    if (msg.method === "session/request_permission") {
      // Tools are off, so this should never arrive. If it does, refuse rather
      // than leave the turn hanging.
      this.child?.stdin.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { outcome: { outcome: "selected", optionId: "reject_once" } },
      }) + "\n");
      return;
    }
    if (msg.method === "fs/read_text_file" || msg.method === "fs/write_text_file") {
      this.child?.stdin.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" },
      }) + "\n");
    }
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolveReq, reject) => {
      this.pending.set(id, { resolve: resolveReq, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params) {
    this.child?.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async newSession(handlers, cwd) {
    await this.start();
    // cwd is per session, not per process: it decides which tree the file tools
    // are rooted in, so each thread can look at a different workspace.
    const res = await this.request("session/new", { cwd: cwd || OMP_CWD, mcpServers: [] });
    this.sessions.set(res.sessionId, handlers);
    return res;
  }

  // Branch a session. `path` is required by the protocol but omp ignores its
  // value: every fork carries the whole conversation, so callers get a full
  // copy with its own id and must trim the visible history themselves.
  async forkSession(sessionId, cwd) {
    await this.start();
    const res = await this.request("session/fork", {
      sessionId, cwd: cwd || OMP_CWD, path: "",
    });
    return res.sessionId;
  }

  // Revive a persisted session in a fresh process.
  async loadSession(sessionId, handlers, cwd) {
    await this.start();
    try {
      const res = await this.request("session/load", {
        sessionId, cwd: cwd || OMP_CWD, mcpServers: [],
      });
      this.sessions.set(sessionId, handlers);
      return res;
    } catch { return null; }
  }
}

const agent = new ChatAgent();

/* ------------------------------------------------------------------ http */

const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};

async function readBody(req) {
  let raw = "";
  for await (const c of req) raw += c;
  return raw ? JSON.parse(raw) : {};
}

/* ------------------------------------------------------------------ notes */

// Notes live in one fixed place, not under the launch directory. A note-taking
// app must show the same notebooks no matter which folder it was started from;
// binding them to cwd meant `cd` elsewhere made every note look deleted. They
// sit next to `threads/` so one directory is the whole backup unit.
const NOTES = resolve(process.env.OMP_CHAT_NOTES || join(DATA_DIR, "notes"));
const INDEX = join(NOTES, "notebooks.json");
const NOTE_LIMIT = 2 * 1024 * 1024;

// Ids come from URLs, so they are validated before touching the filesystem.
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const newId = (prefix) => prefix + randomUUID().replace(/-/g, "").slice(0, 16);

// Two layers: the id regex rejects separators outright, and the resolve check
// catches anything that still escapes the notes dir. Ids are validated before
// the suffix is added — `note_x.md` legitimately contains a dot, so testing the
// joined filename against ID_RE would reject every valid path.
function safeJoin(ids, names = []) {
  if (!ids.every((p) => ID_RE.test(p))) return null;
  const abs = resolve(NOTES, ...ids, ...names);
  if (abs !== NOTES && !abs.startsWith(NOTES + sep)) return null;
  return abs;
}

const noteDir = (nbId) => safeJoin([nbId]);
const notePath = (nbId, noteId) => safeJoin([nbId], [`${noteId}.md`]);
const sourcesDir = (nbId, noteId) => safeJoin([nbId], [`${noteId}.sources`]);
const sourcePath = (nbId, noteId, srcId) =>
  safeJoin([nbId], [`${noteId}.sources`, `${srcId}.md`]);

// Only the path is injected: the model reads the file itself, so a long note
// never costs context on every turn.
const NOTE_CONTEXT = (notePath) =>
  [
    "你正在协助用户整理一条笔记，回答时优先参考它。",
    `笔记文件：${notePath}`,
    `它的来源目录：${notePath.replace(/\.md$/, "")}.sources/`,
    "需要引用时用 read/grep 打开这些文件；读不到就直说，不要猜测笔记内容。",
  ].join("\n");

class CorruptIndex extends Error {}

/* Notes used to live in `<launch dir>/.notes`. Moving them into the shared data
   dir would otherwise look like every notebook vanished, so the first run in a
   directory that still has the old layout copies it over. It copies rather than
   moves: the original stays put for the user to check before deleting, and a
   half-finished copy can never eat the only copy. */
let adopted = null;
async function adoptLegacyNotes() {
  if (adopted !== null) return adopted;
  adopted = "";
  const legacy = resolve(OMP_CWD, ".notes");
  if (legacy === NOTES) return adopted;
  const present = await stat(join(legacy, "notebooks.json")).then((s) => s.isFile()).catch(() => false);
  if (!present) return adopted;
  try {
    await mkdir(NOTES, { recursive: true });
    await cp(legacy, NOTES, { recursive: true, force: false, errorOnExist: false });
    adopted = legacy;
  } catch (e) {
    console.error(`[notes] could not adopt ${legacy}: ${e.message}`);
  }
  return adopted;
}

async function readIndex() {
  let raw;
  try {
    raw = await readFile(INDEX, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    // First run anywhere: pull in the old per-directory layout if this is a
    // directory that had one, then create the index.
    if (await adoptLegacyNotes()) return readIndex();
    // Creating the index here keeps every later writer simple.
    await mkdir(NOTES, { recursive: true });
    const empty = { version: 1, notebooks: [] };
    await writeIndex(empty);
    return empty;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.notebooks)) throw new Error("shape");
    return parsed;
  } catch {
    // Never rewrite what we could not parse — that would destroy the user's
    // only copy of their notebook list.
    throw new CorruptIndex("corrupt index");
  }
}

// Atomic, same trick as threads: temp file then rename, so a crash mid-write
// cannot leave a half-written index behind.
async function writeIndex(index) {
  await mkdir(NOTES, { recursive: true });
  const tmp = `${INDEX}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(index, null, 2), "utf8");
  await rename(tmp, INDEX);
}

const findNotebook = (index, nbId) => index.notebooks.find((n) => n.id === nbId) || null;

// The body's first line is the only truth for a title; the index copy exists
// so listing does not have to open every file.
function parseTitle(content, fallback = "") {
  const first = String(content || "").replace(/^\uFEFF/, "").split("\n", 1)[0].trim();
  if (first.startsWith("# ")) {
    const t = first.slice(2).trim();
    if (t) return t.slice(0, 200);
  }
  return fallback;
}

function htmlToText(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

const htmlTitle = (html) => {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ""));
  return m ? htmlToText(m[1]).slice(0, 200) : "";
};

// Frontmatter is `key: value` lines between --- fences; values never wrap, so
// a line splitter is enough and no YAML dependency is needed.
function parseFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if (v === "null" || v === "") v = null;
    if (k) meta[k] = v;
  }
  return { meta, body: text.slice(m[0].length) };
}

const sourceFile = (kind, url, title, fetchedAt, body) =>
  `---\nsource: ${kind}\nurl: ${url || "null"}\ntitle: ${String(title).replace(/\n/g, " ")}\nfetchedAt: ${fetchedAt}\n---\n\n${body}`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;

  try {
    // Static assets the page loads itself. An explicit allowlist, not a
    // directory server: only these files may leave the process.
    const STATIC = {
      "/": ["index.html", "text/html; charset=utf-8"],
      "/index.html": ["index.html", "text/html; charset=utf-8"],
      "/kernel.js": ["kernel.js", "text/javascript; charset=utf-8"],
      "/io.js": ["io.js", "text/javascript; charset=utf-8"],
      "/view.js": ["view.js", "text/javascript; charset=utf-8"],
    };
    if (req.method === "GET" && STATIC[path]) {
      const [file, type] = STATIC[path];
      const body = await readFile(join(HERE, file), "utf8").catch(() => null);
      if (body === null) return json(res, 404, { error: "not found" });
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      return res.end(body);
    }

    // Workspaces the picker offers: the launch dir plus its immediate
    // subdirectories, which is how people think about "which project am I in".
    if (path === "/api/workspaces" && req.method === "GET") {
      const roots = [OMP_CWD];
      const subs = await readdir(OMP_CWD, { withFileTypes: true }).catch(() => []);
      for (const d of subs) {
        if (!d.isDirectory() || d.name.startsWith(".")) continue;
        roots.push(join(OMP_CWD, d.name));
        if (roots.length >= 40) break;
      }
      return json(res, 200, { current: OMP_CWD, readOnly: READ_ONLY, workspaces: roots });
    }

    if (path === "/api/models") {
      const [{ models }, names] = await Promise.all([loadCatalog(), loadProviderNames()]);
      const groups = groupModels(models, names);
      // Fall back to the pinned default when it still exists in the catalog.
      const known = (sel) => groups.some((g) => g.models.some((m) => m.id === sel));
      return json(res, 200, {
        groups,
        default: known(DEFAULT_MODEL) ? DEFAULT_MODEL : groups[0]?.models[0]?.id ?? null,
      });
    }

    if (path === "/api/threads" && req.method === "GET") {
      return json(res, 200, { threads: await listThreads() });
    }

    if (path === "/api/threads" && req.method === "POST") {
      const body = await readBody(req);
      const asked = typeof body.workspace === "string" ? resolve(body.workspace) : "";
      let cwd = OMP_CWD;
      if (asked) {
        const ok = await stat(asked).then((st) => st.isDirectory()).catch(() => false);
        if (!ok) return json(res, 400, { error: `不是目录：${asked}` });
        cwd = asked;
      }
      const now = Date.now();
      const thread = {
        id: randomUUID(), title: "新对话", createdAt: now, updatedAt: now,
        cwd, sessionId: null, model: null, messages: [],
      };
      await writeThread(thread);
      return json(res, 200, thread);
    }

    const mThread = /^\/api\/threads\/([\w-]+)$/.exec(path);
    if (mThread) {
      const id = mThread[1];
      if (req.method === "GET") {
        const t = await readThread(id);
        return t ? json(res, 200, t) : json(res, 404, { error: "no such thread" });
      }
      if (req.method === "PATCH") {
        const t = await readThread(id);
        if (!t) return json(res, 404, { error: "no such thread" });
        const patch = await readBody(req);
        if (typeof patch.title === "string" && patch.title.trim()) t.title = patch.title.trim().slice(0, 120);
        t.updatedAt = Date.now();
        await writeThread(t);
        return json(res, 200, t);
      }
      if (req.method === "DELETE") {
        const t = await readThread(id);
        if (t?.sessionId) agent.notify("session/cancel", { sessionId: t.sessionId });
        await unlink(threadPath(id)).catch(() => {});
        return json(res, 200, { ok: true });
      }
    }

    if (path === "/api/chat" && req.method === "POST") {
      const { threadId, message, model, notePath } = await readBody(req);
      const thread = await readThread(threadId);
      if (!thread) return json(res, 404, { error: "no such thread" });

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      let acc = "";
      const handlers = {
        onUpdate(u) {
          switch (u.sessionUpdate) {
            case "agent_message_chunk":
              if (u.content?.type === "text") { acc += u.content.text; send("delta", { text: u.content.text }); }
              break;
            case "agent_thought_chunk":
              if (u.content?.type === "text") send("thought", { text: u.content.text });
              break;
            case "tool_call":
              send("tool_call", { id: u.toolCallId, title: u.title, kind: u.kind, status: u.status });
              break;
            case "tool_call_update":
              send("tool_update", {
                id: u.toolCallId, status: u.status,
                content: (u.content || [])
                  .map((c) => c.content?.text).filter(Boolean).join("\n").slice(0, 2000),
              });
              break;
            case "usage_update":
              send("usage", { used: u.used, size: u.size });
              break;
            default:
              break;
          }
        },
        onPermission(rpcId, params) {
          // Writes and shell are denied in the overlay, so anything arriving
          // here should be a read. Approve the first allow option, otherwise
          // reject: never leave the turn hanging on a prompt nobody sees.
          const opts = params.options || [];
          const allow = opts.find((o) => String(o.kind || "").startsWith("allow"));
          send("permission", {
            rpcId, title: params.toolCall?.title, kind: params.toolCall?.kind,
            options: opts.map((o) => ({ id: o.optionId, name: o.name, kind: o.kind })),
          });
          if (allow) {
            agent.child?.stdin.write(JSON.stringify({
              jsonrpc: "2.0", id: rpcId,
              result: { outcome: { outcome: "selected", optionId: allow.optionId } },
            }) + "\n");
          }
        },
        onExit(code) { send("error", { message: `omp 退出（${code}）` }); },
      };

      try {
        let sessionId = thread.sessionId;
        let created = null;
        const cwd = thread.cwd || OMP_CWD;
        if (sessionId && agent.sessions.has(sessionId)) {
          agent.sessions.set(sessionId, handlers);
        } else {
          if (sessionId) {
            const loaded = await agent.loadSession(sessionId, handlers, cwd);
            if (!loaded) sessionId = null;
          }
          if (!sessionId) {
            created = await agent.newSession(handlers, cwd);
            sessionId = created.sessionId;
            thread.sessionId = sessionId;
          }
        }

        const active = thread.model || model;
        if (created) {
          thread.model = active || (created.configOptions || []).find((o) => o.id === "model")?.currentValue || null;
        } else if (active && thread.model !== active) {
          await agent.request("session/set_config_option", {
            sessionId, configId: "model", value: active,
          }).catch((e) => send("error", { message: `切换模型失败：${e.message}` }));
          thread.model = active;
        }

        thread.messages.push({ role: "user", text: message, at: Date.now() });
        if (thread.title === "新对话") {
          thread.title = message.replace(/\s+/g, " ").trim().slice(0, 48) || "新对话";
        }

        // The note context rides on the prompt, not on a system prompt: the
        // agent process is started once with a fixed system prompt, so per-note
        // instructions can only travel with the message. It is stripped from
        // what the UI shows and from the transcript.
        const promptText = notePath
          ? `${NOTE_CONTEXT(notePath)}\n\n${message}`
          : message;

        const result = await agent.request("session/prompt", {
          sessionId, prompt: [{ type: "text", text: promptText }],
        });

        if (acc) thread.messages.push({ role: "assistant", text: acc, at: Date.now() });
        thread.updatedAt = Date.now();
        await writeThread(thread);

        send("done", { stopReason: result?.stopReason, usage: result?.usage, sessionId, title: thread.title });
      } catch (e) {
        send("error", { message: String(e.message || e) });
      }
      return res.end();
    }

    // Fork a thread: copy the stored messages up to `upto` (exclusive) into a
    // new thread whose ACP session is a real fork of the original.
    if (path === "/api/fork" && req.method === "POST") {
      const { threadId, upto } = await readBody(req);
      const src = await readThread(threadId);
      if (!src) return json(res, 404, { error: "no such thread" });

      const cut = Number.isInteger(upto) ? Math.max(0, Math.min(upto, src.messages.length)) : src.messages.length;
      const kept = src.messages.slice(0, cut);

      let forkedSession = null;
      if (src.sessionId) {
        forkedSession = await agent.forkSession(src.sessionId, src.cwd).catch(() => null);
        if (forkedSession) agent.sessions.delete(forkedSession);
      }

      const now = Date.now();
      const base = kept.find((m) => m.role === "user")?.text?.replace(/\s+/g, " ").slice(0, 40) || "分叉对话";
      const title = `⑂ ${base}`;
      const thread = {
        id: randomUUID(),
        title, createdAt: now, updatedAt: now,
        cwd: src.cwd, sessionId: forkedSession,
        model: src.model, messages: kept,
        forkOf: src.id, forkedAt: now,
      };
      await writeThread(thread);
      return json(res, 200, thread);
    }

    if (path === "/api/cancel" && req.method === "POST") {
      const { threadId } = await readBody(req);
      const t = await readThread(threadId);
      if (t?.sessionId) agent.notify("session/cancel", { sessionId: t.sessionId });
      return json(res, 200, { ok: true });
    }

    /* ---------------------------------------------------------- notebooks */

    if (path === "/api/notebooks" && req.method === "GET") {
      const index = await readIndex();
      return json(res, 200, { notebooks: index.notebooks });
    }

    if (path === "/api/notebooks" && req.method === "POST") {
      const body = await readBody(req);
      const name = (typeof body.name === "string" ? body.name.trim() : "").slice(0, 120) || "Untitled notebook";
      const index = await readIndex();
      const nb = { id: newId("nb_"), name, createdAt: new Date().toISOString(), notes: [] };
      index.notebooks.push(nb);
      await writeIndex(index);
      return json(res, 200, { id: nb.id, name: nb.name });
    }

    if (path.startsWith("/api/notebooks/") && path.endsWith("/notes") && req.method === "POST") {
      const nbId = path.slice("/api/notebooks/".length, -"/notes".length);
      const dir = noteDir(nbId);
      if (!dir) return json(res, 400, { error: "invalid id" });
      const index = await readIndex();
      const nb = findNotebook(index, nbId);
      if (!nb) return json(res, 404, { error: "no such notebook" });

      const body = await readBody(req);
      const title = (typeof body.title === "string" ? body.title.trim() : "").slice(0, 200) || "Untitled note";
      const noteId = newId("note_");
      const file = notePath(nbId, noteId);
      if (!file) return json(res, 400, { error: "invalid id" });
      await mkdir(dir, { recursive: true });
      const content = `# ${title}\n\n`;
      await writeFile(file, content, "utf8");
      nb.notes = Array.isArray(nb.notes) ? nb.notes : [];
      nb.notes.push({ id: noteId, title, updatedAt: new Date().toISOString() });
      await writeIndex(index);
      return json(res, 200, { id: noteId, title });
    }

    /* -------------------------------------------------------------- notes */

    if (path.startsWith("/api/notes/")) {
      const rest = path.slice("/api/notes/".length).split("/");
      const isSources = rest.length === 3 && rest[2] === "sources";
      const plain = rest.length === 2;
      if (!isSources && !plain) return json(res, 400, { error: "invalid id" });

      const nbId = rest[0];
      const noteId = rest[1];
      const file = notePath(nbId, noteId);
      if (!file) return json(res, 400, { error: "invalid id" });

      if (plain && req.method === "GET") {
        let st;
        try {
          st = await stat(file);
        } catch {
          return json(res, 404, { error: "no such note" });
        }
        let content = "";
        try {
          content = await readFile(file, "utf8");
        } catch (e) {
          if (e.code !== "ENOENT") throw e;
          return json(res, 404, { error: "no such note" });
        }
        const index = await readIndex();
        const cached = findNotebook(index, nbId)?.notes?.find((n) => n.id === noteId)?.title || "";
        return json(res, 200, {
          id: noteId, title: parseTitle(content, cached), content,
          mtime: st.mtimeMs, path: file,
        });
      }

      if (plain && req.method === "PUT") {
        const body = await readBody(req);
        if (typeof body.content !== "string") return json(res, 400, { error: "content required" });
        if (Buffer.byteLength(body.content, "utf8") > NOTE_LIMIT) return json(res, 413, { error: "too large" });

        if (body.baseMtime !== undefined && body.baseMtime !== null) {
          const st = await stat(file).catch(() => null);
          // A missing file cannot match a base mtime, so treat it as a conflict
          // rather than silently resurrecting a deleted note.
          if (!st || Number(body.baseMtime) !== st.mtimeMs) {
            return json(res, 409, { error: "conflict", mtime: st ? st.mtimeMs : null });
          }
        }

        await mkdir(noteDir(nbId), { recursive: true });
        await writeFile(file, body.content, "utf8");
        const st = await stat(file);

        // Only the parsed title needs syncing back; the body is already on disk.
        const title = parseTitle(body.content, "");
        const index = await readIndex();
        const nb = findNotebook(index, nbId);
        if (nb) {
          nb.notes = Array.isArray(nb.notes) ? nb.notes : [];
          const entry = nb.notes.find((n) => n.id === noteId);
          if (!entry) {
            nb.notes.push({ id: noteId, title, updatedAt: new Date().toISOString() });
            await writeIndex(index);
          } else if (title && entry.title !== title) {
            entry.title = title;
            entry.updatedAt = new Date().toISOString();
            await writeIndex(index);
          }
        }
        return json(res, 200, { ok: true, mtime: st.mtimeMs, title });
      }

      if (plain && req.method === "DELETE") {
        const index = await readIndex();
        const nb = findNotebook(index, nbId);
        if (!nb) return json(res, 404, { error: "no such notebook" });
        await rm(file, { force: true });
        const sdir = sourcesDir(nbId, noteId);
        if (sdir) await rm(sdir, { recursive: true, force: true });
        nb.notes = (Array.isArray(nb.notes) ? nb.notes : []).filter((n) => n.id !== noteId);
        await writeIndex(index);
        return json(res, 200, { ok: true });
      }

      if (isSources && req.method === "GET") {
        const dir = sourcesDir(nbId, noteId);
        if (!dir) return json(res, 400, { error: "invalid id" });
        const names = await readdir(dir).catch(() => []);
        const sources = [];
        for (const name of names.filter((n) => n.endsWith(".md"))) {
          const srcId = name.slice(0, -3);
          if (!ID_RE.test(srcId)) continue;
          const text = await readFile(join(dir, name), "utf8").catch(() => "");
          const { meta } = parseFrontmatter(text);
          const item = { id: srcId, kind: meta.source || null, title: meta.title || "" };
          if (meta.url) item.url = meta.url;
          if (meta.filename) item.filename = meta.filename;
          sources.push(item);
        }
        return json(res, 200, { sources });
      }

      if (isSources && req.method === "POST") {
        const body = await readBody(req);
        const kind = body.kind;
        if (kind !== "web" && kind !== "file" && kind !== "paste") {
          return json(res, 400, { error: "invalid kind" });
        }
        const dir = sourcesDir(nbId, noteId);
        if (!dir) return json(res, 400, { error: "invalid id" });
        if (!(await stat(file).catch(() => null))) return json(res, 404, { error: "no such note" });

        let title = "";
        let url = null;
        let filename;
        let text = "";

        if (kind === "web") {
          if (typeof body.url !== "string" || !/^https?:\/\//i.test(body.url)) {
            return json(res, 400, { error: "url required" });
          }
          url = body.url;
          let r;
          try {
            r = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "follow" });
          } catch (e) {
            return json(res, 502, { error: `fetch failed: ${e.message || e}` });
          }
          if (!r.ok) return json(res, 502, { error: `fetch failed: HTTP ${r.status}` });
          const raw = await r.text();
          text = htmlToText(raw);
          title = (typeof body.title === "string" && body.title.trim()) || htmlTitle(raw) || url;
        } else if (kind === "file") {
          if (typeof body.filename === "string" && body.filename.trim()) filename = body.filename.trim().slice(0, 200);
          text = typeof body.content === "string" ? body.content : "";
          title = (typeof body.title === "string" && body.title.trim()) || filename || "file";
        } else {
          text = typeof body.content === "string" ? body.content : "";
          const firstLine = text.trim().split("\n", 1)[0].trim().slice(0, 60);
          title = (typeof body.title === "string" && body.title.trim()) || firstLine || "paste";
        }

        const srcId = newId("src_");
        const file2 = sourcePath(nbId, noteId, srcId);
        if (!file2) return json(res, 400, { error: "invalid id" });
        await mkdir(dir, { recursive: true });
        let fm = sourceFile(kind, url, title, new Date().toISOString(), text);
        if (filename) fm = fm.replace("\nfetchedAt:", `\nfilename: ${filename}\nfetchedAt:`);
        await writeFile(file2, fm, "utf8");
        return json(res, 200, { id: srcId, kind, title });
      }

      return json(res, 405, { error: "method not allowed" });
    }

    if (path.startsWith("/api/sources/") && req.method === "DELETE") {
      const parts = path.slice("/api/sources/".length).split("/");
      if (parts.length !== 3) return json(res, 400, { error: "invalid id" });
      const file = sourcePath(parts[0], parts[1], parts[2]);
      if (!file) return json(res, 400, { error: "invalid id" });
      await rm(file, { force: true });
      return json(res, 200, { ok: true });
    }

    json(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof CorruptIndex) {
      if (!res.headersSent) json(res, 500, { error: "corrupt index" });
      else res.end();
      return;
    }
    if (!res.headersSent) json(res, 500, { error: String(e.message || e) });
    else res.end();
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`omp-chat  http://127.0.0.1:${PORT}/`);
  console.log(`mode: ${READ_ONLY ? "pure chat (no file access)" : `chat + read-only files (${READ_TOOLS})`}`);
  console.log(`profile: ${PROFILE}   cwd: ${OMP_CWD}   data: ${DATA_DIR}`);
  console.log(`notes: ${NOTES}   threads: ${THREADS}`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { agent.child?.kill(); process.exit(0); });
}
