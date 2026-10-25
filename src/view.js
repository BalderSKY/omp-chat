/* view.js — plane B: stateless projection.
 *
 * Contract: every exported renderer takes state and returns nothing but DOM.
 * Nothing here dispatches actions or performs I/O; click handlers are injected
 * by the caller so this file stays free of policy.
 */
import { threadSections, noteOf, notebookOfNote } from "./kernel.js";

const $ = (sel, root = document) => root.querySelector(sel);

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* Body-level state is expressed as data attributes and a handful of classes.
   Ten independent booleans used to live here; density alone needed two of them,
   which allowed an impossible state where both were set. */
export function renderChrome(state) {
  const body = document.body;
  const root = document.documentElement;
  const p = state.prefs;

  root.dataset.theme = p.theme;
  body.dataset.density = p.density;
  body.dataset.layout = p.layout;
  body.dataset.align = p.align;
  body.classList.toggle("collapsed", !state.ui.panels.sidebar);
  body.classList.toggle("hide-thoughts", !p.showThoughts);
  body.classList.toggle("hide-tools", !p.showTools);
  body.classList.toggle("show-ts", !!p.timestamps);
  body.classList.toggle("preview", state.ui.noteMode === "preview");
  body.classList.toggle("note-open", state.ui.panels.noteBody);

  if (p.accent) root.style.setProperty("--accent", p.accent);
  if (p.contentWidth) root.style.setProperty("--colw", p.contentWidth + "px");
  if (p.sidebarWidth) root.style.setProperty("--sidew", p.sidebarWidth + "px");
  $("#note-pane").hidden = !state.ui.panels.noteBody;
}

/* One tree renderer for both the thread list and the notebook list: same
   grouping-then-rows topology, different row builders. */
function renderTree(host, sections, rowOf, emptyText) {
  host.innerHTML = "";
  if (!sections.some((s) => s.items.length)) {
    host.innerHTML = `<div class="empty-note">${escapeHtml(emptyText)}</div>`;
    return;
  }
  for (const section of sections) {
    if (section.label) {
      const label = document.createElement("div");
      label.className = "label";
      label.textContent = section.label;
      host.appendChild(label);
    }
    for (const item of section.items) host.appendChild(rowOf(item));
  }
}

export function renderThreads(state, { onOpen, onPin, onRename, onDelete, now }) {
  const sections = threadSections(state, now);
  renderTree($("#threads"), sections, (t) => {
    const el = document.createElement("div");
    el.className = "thread" + (t.id === state.ui.currentThread ? " active" : "");
    const forkMark = t.forkOf
      ? `<span class="forkmark" title="分叉自另一对话"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="6" cy="5" r="2"/><circle cx="18" cy="5" r="2"/><circle cx="12" cy="19" r="2"/><path d="M6 7v2a3 3 0 003 3h6a3 3 0 003-3V7"/><path d="M12 14v3"/></svg></span>`
      : "";
    el.innerHTML = `${forkMark}<span class="t">${escapeHtml(String(t.title || "").replace(/^⑂\s*/, ""))}</span>
      <span class="acts">
        <button data-act="pin" title="${t.pinned ? "取消置顶" : "置顶"}">${t.pinned ? "★" : "☆"}</button>
        <button data-act="rename" title="重命名">✎</button>
        <button data-act="delete" title="删除">🗑</button>
      </span>`;
    el.addEventListener("click", (e) => {
      const act = e.target.closest("button")?.dataset.act;
      if (!act) return onOpen(t.id);
      e.stopPropagation();
      if (act === "pin") onPin(t.id);
      else if (act === "rename") onRename(el, t);
      else if (act === "delete") onDelete(t);
    });
    return el;
  }, state.ui.filter.trim() ? "没有匹配的对话" : "还没有对话");
}

export function renderNotebooks(state, { onOpenNote, onToggle }) {
  const host = $("#nb-list");
  host.innerHTML = "";
  if (!state.entities.notebooks.size) {
    host.innerHTML = `<div class="np-empty">还没有笔记本。<br>点上方 ＋ 建一个。</div>`;
    return;
  }
  for (const nb of state.entities.notebooks.values()) {
    const row = document.createElement("div");
    row.className = "nb-row" + (nb.collapsed ? "" : " open");
    const count = [...state.entities.notes.values()].filter((n) => n.nbId === nb.id).length;
    row.innerHTML = `<span class="car">▸</span><span>${escapeHtml(nb.name)}</span>
      <span class="cnt">${count}</span>`;
    row.onclick = () => onToggle(nb.id);
    host.appendChild(row);

    const list = document.createElement("div");
    list.className = "nb-notes";
    list.hidden = nb.collapsed;
    for (const note of state.entities.notes.values()) {
      if (note.nbId !== nb.id) continue;
      const el = document.createElement("div");
      el.className = "note-row" + (note.id === state.ui.currentNote ? " on" : "");
      el.innerHTML = `<span class="dot"></span><span class="t">${escapeHtml(note.title)}</span>`;
      // The notebook is not a click target for the row: opening a note is the
      // only action, so no propagation tricks are needed to keep them apart.
      el.onclick = () => onOpenNote(note.id);
      list.appendChild(el);
    }
    if (!count) {
      const empty = document.createElement("div");
      empty.className = "np-empty";
      empty.style.padding = "4px 8px 8px";
      empty.textContent = "空笔记本";
      list.appendChild(empty);
    }
    host.appendChild(list);
  }
}

export function renderNoteHead(state) {
  const note = noteOf(state, state.ui.currentNote);
  $("#ed-title").textContent = note ? note.title : "未选择笔记";
  for (const btn of document.querySelectorAll(".seg [data-mode]")) {
    btn.classList.toggle("on", btn.dataset.mode === state.ui.noteMode);
  }
}

export function renderSources(state, { onDelete }) {
  const noteId = state.ui.currentNote;
  const list = noteId
    ? [...state.entities.sources.values()].filter((s) => s.noteId === noteId)
    : [];
  $("#src-count").textContent = list.length;
  const host = $("#src-list");
  host.innerHTML = "";
  for (const s of list) {
    const row = document.createElement("div");
    row.className = "src-row";
    row.innerHTML = `<span class="k">${escapeHtml(String(s.kind).slice(0, 1))}</span>
      <span class="nm">${escapeHtml(s.title || s.filename || s.url || "来源")}</span><span class="x">✕</span>`;
    row.querySelector(".x").onclick = (e) => {
      e.stopPropagation();
      onDelete(s);
    };
    host.appendChild(row);
  }
  if (!list.length) host.innerHTML = `<div class="np-empty" style="padding:4px 6px">还没有来源</div>`;
}

export { escapeHtml };
