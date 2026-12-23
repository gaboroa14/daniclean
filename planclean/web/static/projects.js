"use strict";
// daniclean projects: every PDF you open becomes a project, saved in this browser (IndexedDB):
// the PDF itself, your changes, and a thumbnail. Nothing goes to the server beyond what opening
// the file already sends. Shares globals with app.js (state, els, drawList, upload, ...).

const PROJECTS = {
  db: null,           // IDBDatabase, or false when the browser won't give us one
  current: null,      // the open project's record
  saveTimer: 0,
  thumbTimer: 0,
  savedAt: 0,
};

function idb() {
  if (PROJECTS.db !== null) return Promise.resolve(PROJECTS.db);
  return new Promise((resolve) => {
    let req;
    try { req = indexedDB.open("daniclean", 1); } catch { PROJECTS.db = false; resolve(false); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore("projects", { keyPath: "id" });
      db.createObjectStore("files");  // project id -> the PDF (Blob)
    };
    req.onsuccess = () => { PROJECTS.db = req.result; resolve(PROJECTS.db); };
    req.onerror = req.onblocked = () => { PROJECTS.db = false; resolve(false); };
  });
}
async function tx(store, mode, fn) {
  const db = await idb();
  if (!db) return undefined;
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    const r = fn(s);
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => resolve(out);
    t.onerror = t.onabort = () => reject(t.error || new Error("storage error"));
  });
}
const projGet = (id) => tx("projects", "readonly", (s) => s.get(id));
const projPut = (rec) => tx("projects", "readwrite", (s) => s.put(rec));
const projAll = () => tx("projects", "readonly", (s) => s.getAll());
const fileGet = (id) => tx("files", "readonly", (s) => s.get(id));
const fileHas = (id) => tx("files", "readonly", (s) => s.count(id));
const filePut = (id, blob) => tx("files", "readwrite", (s) => s.put(blob, id));

function baseName(name) { return String(name || "Untitled").replace(/\.pdf$/i, ""); }

// called once the server has the file: the project for it, created the first time
async function projectOpened(doc, file) {
  const now = Date.now();
  let rec = null;
  try { rec = await projGet(doc.id); } catch { /* no storage */ }
  if (!rec) rec = { id: doc.id, name: baseName(doc.name), created: now, modified: now };
  Object.assign(rec, { file: doc.name, pages: doc.pages, size: file ? file.size : rec.size, opened: now });
  PROJECTS.current = rec;
  try {
    await projPut(rec);
    if (file && !(await fileHas(doc.id))) {
      await filePut(doc.id, file);
      rec.stored = true;
      await projPut(rec);
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    }
  } catch (err) {
    rec.stored = false;
    toast("This project's PDF couldn't be stored in the browser (" + (err && err.name === "QuotaExceededError" ? "it's full" : "storage unavailable")
      + "): your changes are still saved, but you'll need to pick the file again to reopen it.", true, 8000);
    try { await projPut(rec); } catch { /* */ }
  }
  renderProjectTitle();
  return rec;
}

// autosave: called after every change (and page turn); writes shortly after the last one
function projectSaveSoon() {
  if (!PROJECTS.current || !state.doc) return;
  setSaveStatus("saving");
  clearTimeout(PROJECTS.saveTimer);
  PROJECTS.saveTimer = setTimeout(projectSaveNow, 400);
  clearTimeout(PROJECTS.thumbTimer);
  PROJECTS.thumbTimer = setTimeout(projectThumbNow, 1500);
}
async function projectSaveNow(touch = true) {
  const rec = PROJECTS.current;
  if (!rec || !state.doc || rec.id !== state.doc.id) return;
  rec.state = {
    overrides: [...state.overrides], pageViews: state.pageViews, settings: state.settings, page: state.page,
    types: typeof p3 !== "undefined" ? [...p3.types] : [],
    elHeights: typeof p3 !== "undefined" ? [...p3.elHeights] : [],
    elColors: typeof p3 !== "undefined" ? [...p3.elColors] : [],
  };
  rec.changes = state.overrides.size;
  if (touch) rec.modified = Date.now();
  try { await projPut(rec); PROJECTS.savedAt = Date.now(); setSaveStatus("saved"); }
  catch { setSaveStatus("error"); }
}
// a page turn is remembered (to reopen where you were) without counting as a change
function projectRememberPage() {
  if (!PROJECTS.current || !state.doc) return;
  clearTimeout(PROJECTS.saveTimer);
  PROJECTS.saveTimer = setTimeout(() => projectSaveNow(false), 400);
  clearTimeout(PROJECTS.thumbTimer);
  if (!PROJECTS.current.thumb) PROJECTS.thumbTimer = setTimeout(projectThumbNow, 300);  // first look: give the list a picture soon
}
window.addEventListener("pagehide", () => {
  if (PROJECTS.saveTimer) { clearTimeout(PROJECTS.saveTimer); projectSaveNow(); }
  if (PROJECTS.current && !PROJECTS.current.thumb) { clearTimeout(PROJECTS.thumbTimer); projectThumbNow(); }
});

// what a project remembers, put back (false when it remembers nothing)
function projectRestore(rec) {
  const s = rec && rec.state;
  if (!s) return false;
  state.overrides = new Map(s.overrides || []); state.pageViews = s.pageViews || {};
  state.settings = { ...state.settings, ...(s.settings || {}) };
  if (typeof p3 !== "undefined" && s.types) p3.types = new Map(s.types);
  if (typeof p3 !== "undefined" && s.elHeights) p3.elHeights = new Map(s.elHeights);
  if (typeof p3 !== "undefined" && s.elColors) p3.elColors = new Map(s.elColors);
  syncSettingsUI();
  return true;
}

// a small picture of the cleaned drawing, light whatever the theme, for the project list
function projectThumbNow() {
  const rec = PROJECTS.current;
  if (!rec || !state.data || !els.length) return;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const e of els) {
    if (!e.bbox || removed(e) || e.dim) continue;
    x0 = Math.min(x0, e.bbox[0]); y0 = Math.min(y0, e.bbox[1]); x1 = Math.max(x1, e.bbox[2]); y1 = Math.max(y1, e.bbox[3]);
  }
  if (!(x1 > x0 && y1 > y0)) return;
  const W = 360, H = 240, pad = 12;
  const sc = Math.min((W - 2 * pad) / (x1 - x0), (H - 2 * pad) / (y1 - y0));
  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const c = cv.getContext("2d");
  c.fillStyle = "#fff"; c.fillRect(0, 0, W, H);
  c.setTransform(sc, 0, 0, sc, W / 2 - (x0 + x1) / 2 * sc, H / 2 - (y0 + y1) / 2 * sc);
  c.lineCap = "round"; c.lineJoin = "round";
  const hair = 0.6 / sc;
  for (const { item } of drawList) {
    if (item.gone) continue;
    if (item.f && item.f !== "#ffffff" && item.s === null) { c.fillStyle = "#9aa3b0"; c.fill(item.path, item.eo ? "evenodd" : "nonzero"); }
    if (item.s !== null) {
      const g = Math.round(Math.min(item.s, 0.8) * 255);
      c.strokeStyle = `rgb(${g},${g},${g})`; c.lineWidth = Math.max(item.w, hair); c.stroke(item.path);
    }
  }
  rec.thumb = cv.toDataURL("image/jpeg", 0.82);
  rec.thumbPage = state.page;
  projPut(rec).catch(() => {});
}

// ---------- the open project's name and save status, in the top bar ----------
function renderProjectTitle() {
  const el = $("docname");
  const rec = PROJECTS.current;
  if (!state.doc) { el.innerHTML = ""; return; }
  const name = rec ? rec.name : baseName(state.doc.name);
  el.innerHTML = `<button class="projname" title="Rename this project">${esc(name)}</button><span id="savestate" class="savestate"></span>`;
  el.querySelector(".projname").addEventListener("click", () => startRename(el.querySelector(".projname"), rec, () => renderProjectTitle()));
  setSaveStatus(PROJECTS.savedAt ? "saved" : rec ? "ready" : "off");
}
function setSaveStatus(s) {
  const el = $("savestate");
  if (!el) return;
  const text = { saving: "Saving…", saved: "Saved", ready: "Autosave on", error: "Not saved", off: "" }[s] || "";
  el.textContent = text;
  el.className = "savestate " + s;
  el.title = s === "error" ? "Not saved: the browser refused, so your last changes may be lost if you close this tab"
    : s === "off" ? "" : `${text}. Changes are saved in this browser as you work`;
}

// inline rename: the name turns into a text box; Enter or leaving it saves, Esc cancels
function startRename(anchor, rec, done) {
  if (!rec) return;
  const input = document.createElement("input");
  input.className = "renamebox";
  input.value = rec.name;
  input.maxLength = 120;
  input.setAttribute("aria-label", "Project name");
  anchor.replaceWith(input);
  input.focus(); input.select();
  let finished = false;
  const finish = async (keep) => {
    if (finished) return;
    finished = true;
    const name = input.value.trim();
    if (keep && name && name !== rec.name) {
      try {
        // write the name into the newest copy, so a rename never rolls back an autosave
        const cur = PROJECTS.current && PROJECTS.current.id === rec.id ? PROJECTS.current : null;
        const fresh = cur || (await projGet(rec.id)) || rec;
        fresh.name = name; rec.name = name;
        await projPut(fresh);
      } catch { toast("Couldn't save the new name", true); }
    }
    done();
  };
  input.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") finish(true);
    if (ev.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

// ---------- recent projects ----------
function whenText(t) {
  const d = new Date(t), now = new Date();
  const mins = Math.round((now - d) / 60000);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86400000);
  if (days === 0) return `today ${time}`;
  if (days === 1) return `yesterday ${time}`;
  if (days < 7) return `${d.toLocaleDateString([], { weekday: "long" })} ${time}`;
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}
function bytesText(n) { return n >= 2 ** 20 ? `${(n / 2 ** 20).toFixed(n >= 10 * 2 ** 20 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`; }

async function renderRecent(box, { compact = false } = {}) {
  let list = [];
  try { list = (await projAll()) || []; } catch { /* no storage */ }
  if (PROJECTS.db === false) { box.innerHTML = ""; box.hidden = true; return; }
  list.sort((a, b) => (b.modified || 0) - (a.modified || 0));
  box.hidden = !list.length && compact;
  if (!list.length) { box.innerHTML = `<div class="muted recent-none">No recent projects</div>`; return; }
  let used = "";
  try { const est = navigator.storage && navigator.storage.estimate && await navigator.storage.estimate(); if (est && est.usage) used = `${bytesText(est.usage)} in this browser`; } catch { /* */ }
  box.innerHTML = `
    <div class="recent-head"><b>Recent projects</b><span class="muted">${used}</span></div>
    <div class="recent-list">${list.map((p) => `
      <div class="proj${state.doc && state.doc.id === p.id ? " current" : ""}" data-id="${esc(p.id)}" tabindex="0" role="button" title="Open ${esc(p.name)}">
        <div class="proj-thumb">${p.thumb ? `<img alt="" src="${p.thumb}">` : `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 3h18v18H3z M3 12h7V3m0 9h5m0 9v-5m6-7h-5"/></svg>`}</div>
        <div class="proj-info">
          <div class="proj-name"><span class="pn">${esc(p.name)}</span></div>
          <div class="proj-meta" title="Last changed ${esc(new Date(p.modified).toLocaleString())}">Changed ${esc(whenText(p.modified))}</div>
          <div class="proj-meta muted">${p.pages || "?"} page${p.pages === 1 ? "" : "s"}${p.size ? " · " + bytesText(p.size) : ""}${p.changes ? ` · ${p.changes} change${p.changes === 1 ? "" : "s"}` : ""}${p.stored === false ? " · PDF not stored" : ""}</div>
        </div>
        <div class="proj-actions">
          <button class="pbtn ren" title="Rename" aria-label="Rename ${esc(p.name)}"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4"/></svg></button>
          <button class="pbtn del" title="Remove from this browser" aria-label="Remove ${esc(p.name)}"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>
        </div>
      </div>`).join("")}</div>`;
  box.querySelectorAll(".proj").forEach((row) => {
    const p = list.find((x) => x.id === row.dataset.id);
    const open = () => openProject(p);
    row.addEventListener("click", (ev) => { if (!ev.target.closest(".proj-actions, .renamebox")) open(); });
    row.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && ev.target === row) open(); });
    row.querySelector(".ren").addEventListener("click", (ev) => {
      ev.stopPropagation();
      startRename(row.querySelector(".pn"), p, () => { if (PROJECTS.current && PROJECTS.current.id === p.id) renderProjectTitle(); renderRecent(box, { compact }); });
    });
    row.querySelector(".del").addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!confirm(`Remove "${p.name}" from this browser? Its saved changes and stored PDF are deleted (the PDF file on your computer isn't touched).`)) return;
      await deleteProject(p);
      renderRecent(box, { compact });
    });
  });
}

async function deleteProject(p) {
  try {
    await tx("projects", "readwrite", (s) => s.delete(p.id));
    await tx("files", "readwrite", (s) => s.delete(p.id));
  } catch { toast("Couldn't remove it", true); return; }
  try { localStorage.removeItem(`planclean:${p.file}:${p.pages}`); localStorage.removeItem(`daniclean:types:${p.file}:${p.pages}`); } catch { /* */ }
  if (PROJECTS.current && PROJECTS.current.id === p.id) { PROJECTS.current = null; PROJECTS.savedAt = 0; renderProjectTitle(); }
  toast(`Removed "${p.name}"`);
}

async function openProject(p) {
  closeProjects();
  if (state.doc && state.doc.id === p.id) return;
  let blob = null;
  try { blob = await fileGet(p.id); } catch { /* */ }
  if (!blob) {
    toast(`The PDF for "${p.name}" isn't stored in this browser: choose ${p.file} again and your changes come back.`, true, 8000);
    $("file").click();
    return;
  }
  await upload(new File([blob], p.file || "sheet.pdf", { type: "application/pdf" }));
}

// the Projects panel, from the top bar
function openProjects() {
  const m = $("projects");
  m.hidden = false;
  renderRecent($("projlist"));
}
function closeProjects() { $("projects").hidden = true; }
$("file").addEventListener("change", closeProjects);
window.addEventListener("keydown", (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "o") { ev.preventDefault(); $("file").click(); }
});
$("projectsBtn").addEventListener("click", () => ($("projects").hidden ? openProjects() : closeProjects()));
$("projects").addEventListener("click", (ev) => { if (ev.target === $("projects")) closeProjects(); });
$("projclose").addEventListener("click", closeProjects);
window.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && !$("projects").hidden) { closeProjects(); ev.stopPropagation(); } }, true);

function renderStartRecent() { if (!state.doc) renderRecent($("recent"), { compact: true }); }
renderStartRecent();
