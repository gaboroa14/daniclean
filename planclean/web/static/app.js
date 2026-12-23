"use strict";
// daniclean web client: draws the cleaned sheet on a canvas, lets you click elements away
// (or back), and asks the server for the PDF / DXF / audit with your changes applied.

const $ = (id) => document.getElementById(id);
const canvas = $("canvas");
const ctx = canvas.getContext("2d");

const state = {
  config: null,
  doc: null,            // {id, name, pages}
  page: 1,
  data: null,           // server payload for the current page
  pageViews: {},        // "1" -> "auto" | "id,id"
  overrides: new Map(), // "VIEW:ID" -> "drop" | "keep"
  history: [], future: [],
  showRemoved: false,
  settings: { symbol_size: 12, disable: [] },
  findings: null,       // audit result per page, keyed by page number
  findingsStale: false,
  selected: null,       // element id being looked at (check result, removed item, change)
  openGroups: new Set(["manual"]),  // open groups in the Removed list
  hover: null,          // element index
  focus: null,          // element index briefly highlighted (finding zoom)
  hoverView: null,
  hoverItem: null,      // the item under the pointer (for removing one layer of an element)
  clickMode: "element", // what a click removes: element | part (its layer in this element)
  layerFocus: null,     // style or part key highlighted from the Layers list
  showColors: false,    // draw lines in their original colours instead of gray
  openLayers: new Set(),
  empty: new Map(),     // page -> why it has nothing to clean (cover, notes, blank)
  showEmpty: false,
  scanToken: 0,
  view: { scale: 1, tx: 0, ty: 0 },
};

const viewNames = new Map();  // view id -> title, remembered across pages
function viewName(id) { return viewNames.get(id) || `Drawing ${id}`; }

// ---------- geometry prepared per page ----------
let els = [];        // [{id, rule, fixture, bbox, items:[{s,f,eo,w,path,i}], area}]
let drawList = [];   // [{e, item}] in content order
let grid = null;     // hit grid
let elById = new Map();  // "VIEW:ID" -> index into els
let partNames = [];      // part keys of this page, indexed by item.p
const CELL = 12;

// Part keys: "s|rrggbb|width|dash|line" / "s|...|mark" for strokes, "f|rrggbb" for fills.
// The style is the key without the shape ("s|rrggbb|width|dash").
function styleOf(pk) { return /\|(line|mark)$/.test(pk) ? pk.slice(0, pk.lastIndexOf("|")) : pk; }

function prepare(data) {
  els = data.elements.map((e) => ({ ...e, area: e.bbox ? (e.bbox[2] - e.bbox[0]) * (e.bbox[3] - e.bbox[1]) : 0 }));
  elById = new Map(els.map((e, i) => [e.id, i]));
  drawList = [];
  partNames = data.parts || [];
  const segs = [];  // flat x1,y1,x2,y2
  const segEl = [];
  const segIt = [];
  els.forEach((e, ei) => {
    e.items.forEach((it, ii) => {
      it.pk = partNames[it.p] || (it.f && it.s === null ? "f|" + it.f.slice(1) : "s|000000|1.00|-|line");
      it.st = styleOf(it.pk);
      it.color = "#" + it.pk.split("|")[1];
      const p = new Path2D();
      for (const d of it.d) {
        p.moveTo(d[0], d[1]);
        for (let k = 2; k < d.length; k += 2) p.lineTo(d[k], d[k + 1]);
        for (let k = 2; k < d.length; k += 2) { segs.push(d[k - 2], d[k - 1], d[k], d[k + 1]); segEl.push(ei); segIt.push(ii); }
      }
      it.path = p;
      drawList.push({ e: ei, item: it });
    });
  });
  drawList.sort((a, b) => a.item.i - b.item.i);
  // spatial hash of segments for click/hover lookup
  const cells = new Map();
  const n = segEl.length;
  for (let s = 0; s < n; s++) {
    const x1 = segs[4 * s], y1 = segs[4 * s + 1], x2 = segs[4 * s + 2], y2 = segs[4 * s + 3];
    const cx0 = Math.floor(Math.min(x1, x2) / CELL), cx1 = Math.floor(Math.max(x1, x2) / CELL);
    const cy0 = Math.floor(Math.min(y1, y2) / CELL), cy1 = Math.floor(Math.max(y1, y2) / CELL);
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 400) {  // long diagonal: walk along it instead of its box
      const steps = Math.ceil(Math.hypot(x2 - x1, y2 - y1) / (CELL / 2));
      const seen = new Set();
      for (let j = 0; j <= steps; j++) {
        const key = Math.floor((x1 + (x2 - x1) * j / steps) / CELL) + "," + Math.floor((y1 + (y2 - y1) * j / steps) / CELL);
        if (!seen.has(key)) { seen.add(key); push(cells, key, s); }
      }
      continue;
    }
    for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) push(cells, cx + "," + cy, s);
  }
  grid = { cells, segs: Float32Array.from(segs), segEl: Int32Array.from(segEl), segIt: Int32Array.from(segIt) };
  recomputeGone();
}

// ---------- layers: which items are gone ----------
// A part of an element (VIEW:EL~PART) beats the element's own fate, which beats a layer
// (VIEW:*~PART). PART may be a whole style or style + shape; the more exact one wins.
function lookupPart(prefix, pk) {
  const o = state.overrides;
  const v = o.get(`${prefix}~${pk}`);
  return v !== undefined ? v : o.get(`${prefix}~${styleOf(pk)}`);
}
function layerLookup(view, pk) {  // a layer choice in this drawing, else one for the whole sheet
  return lookupPart(`${view}:*`, pk) ?? lookupPart(`${sheetPrefix()}:*`, pk);
}
function baseGone(e, it) {  // gone, leaving out the element's own part overrides
  if (removed(e)) return true;
  return layerLookup(e.view, it.pk) === "drop";
}
function recomputeGone() {
  for (const e of els) {
    const whole = removed(e);
    let gone = 0;
    for (const it of e.items) {
      const own = lookupPart(e.id, it.pk);
      if (own !== undefined) { it.gone = own === "drop"; it.byPart = it.gone; }
      else if (whole) { it.gone = true; it.byPart = false; }
      else { it.gone = layerLookup(e.view, it.pk) === "drop"; it.byPart = it.gone; }
      if (it.gone) gone++;
    }
    e.nGone = gone;
    e.partial = !whole && gone > 0;           // some layers taken out
    e.partKept = whole && gone < e.items.length;  // removed, but a layer brought back
  }
}
function push(m, k, v) { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); }

// Shared by the CSS status dots, drawing and element previews.
const scheme = matchMedia("(prefers-color-scheme: dark)");
const picker = $("appearance");
if (![...picker.querySelectorAll('[name="design"]')].some(input => input.value === appearance.design)) {
  appearance.design = "default";
}
for (const input of picker.querySelectorAll("input")) {
  input.checked = input.value === (input.name === "theme" ? mode : appearance.design);
}

// A CSS colour (custom property, maybe a color-mix) as "#rrggbb", for things that aren't CSS (three.js)
let colorProbe = null, colorCtx = null;
function cssColor(prop, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(prop).trim();
  if (!v) return fallback;
  if (!colorProbe) {
    colorProbe = document.createElement("i"); colorProbe.style.display = "none"; document.body.appendChild(colorProbe);
    colorCtx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    colorCtx.canvas.width = colorCtx.canvas.height = 1;
  }
  colorProbe.style.color = ""; colorProbe.style.color = v;
  if (!colorProbe.style.color) return fallback;  // not a colour
  colorCtx.clearRect(0, 0, 1, 1);
  colorCtx.fillStyle = "#000"; colorCtx.fillStyle = getComputedStyle(colorProbe).color;
  colorCtx.fillRect(0, 0, 1, 1);
  const [r, g, b] = colorCtx.getImageData(0, 0, 1, 1).data;
  return "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const clownBrand = document.querySelector(".brand");
let hornContext, hornBus;
const hornClips = new Map();
const laughs = ["laugh", "laugh2", "laugh3", "laugh4", "laugh5"];
const sighs = ["sob", "whimper", "boohoo", "blubber", "wail", "bawl", "hiccup"];
let lastLaugh, lastSigh;

function loadClip(name) {
  if (!hornClips.has(name)) {
    const bytes = fetch(`/static/vendor/sounds/${name}.mp3`, {mode: "same-origin"})
      .then(response => {
        if (!response.ok) throw new Error("Missing clown clip");
        return response.arrayBuffer();
      });
    bytes.catch(() => hornClips.delete(name));
    const entry = {bytes};
    // Safari plays <audio> far more reliably than Web Audio (autoplay rules; on iPhone the
    // silent switch mutes Web Audio). A blob: URL is local, so no range requests either.
    bytes.then(data => {
      entry.url = URL.createObjectURL(new Blob([data.slice(0)], {type: "audio/mpeg"}));
      entry.audio = new Audio(entry.url);
      entry.audio.preload = "auto";
      entry.audio.load();
    }, () => {});
    hornClips.set(name, entry);
  }
  return hornClips.get(name);
}
let clownPlaying = null;  // the <audio> sounding now
function stopClownAudio() {
  if (clownPlaying) { clownPlaying.pause(); clownPlaying = null; }
}

function pickReaction(pool, previous) {
  const options = pool.filter(name => name !== previous);
  return options[Math.floor(Math.random() * options.length)];
}
let lastReaction = -Infinity;
document.addEventListener("daniclean:removed", () => {
  const now = performance.now();
  if (appearance.design !== "clown" || now - lastReaction < 700) return;
  lastReaction = now;
  playClownSound(true);
});

function honk() {
  if (appearance.design !== "clown") return;
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
    clownBrand.animate([{scale:"1"}, {scale:"1.13 .72"}, {scale:".92 1.18"}, {scale:"1"}], 300);
  }
  playClownSound(false);
}

function playClownSound(reaction) {
  const sad = document.documentElement.dataset.theme === "dark";
  let clip = sad ? "trombone" : "honk";
  if (reaction) {
    if (sad) clip = lastSigh = pickReaction(sighs, lastSigh);
    else clip = lastLaugh = pickReaction(laughs, lastLaugh);
  }
  const entry = loadClip(clip);
  if (entry.audio) {  // loaded: start it right here, inside the click
    stopClownAudio();
    hornBus?.gain.setTargetAtTime(0, hornContext.currentTime, .01);
    const a = entry.audio;
    a.volume = 1;
    try { a.currentTime = 0; } catch { /* not seekable yet */ }
    clownPlaying = a;
    const p = a.play();
    if (p && p.catch) p.catch(() => { if (clownPlaying === a) clownPlaying = null; playClownWebAudio(reaction, clip, sad); });
    return;
  }
  playClownWebAudio(reaction, clip, sad);  // first click before the clips arrived
}

async function playClownWebAudio(reaction, clip, sad) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  const ctx = hornContext ??= new AC();
  // Start unlocking Web Audio in the gesture, before waiting for clip data.
  const ready = ctx.state === "running" ? Promise.resolve() : ctx.resume();
  hornBus?.gain.setTargetAtTime(0, ctx.currentTime, .01);
  const bus = hornBus = ctx.createGain();
  bus.connect(ctx.destination);
  stopClownAudio();
  try {
    await ready;
    const entry = loadClip(clip);
    // Older WebKit only calls the callbacks. Decode each buffer once.
    entry.decoded ??= entry.bytes.then(bytes => new Promise((resolve, reject) => {
      ctx.decodeAudioData(bytes, resolve, reject)?.then(resolve, reject);
    }));
    const buffer = await entry.decoded;
    if (bus !== hornBus || appearance.design !== "clown") return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(bus);
    source.start();
  } catch {
    hornClips.delete(clip);
    if (!reaction && bus === hornBus && appearance.design === "clown") synthHorn(ctx, sad);
  }
}

function synthHorn(ctx, sad) {
  const now = ctx.currentTime;
  const notes = sad ? [294, 277, 262, 247] : [490, 435];
  notes.forEach((hz, i) => {
    const start = now + i * (sad ? .39 : .2);
    const last = i === notes.length - 1;
    const end = start + (sad ? (last ? 1.15 : .34) : (last ? .24 : .14));
    const reed = ctx.createOscillator();
    reed.type = sad ? "sawtooth" : "square";
    reed.frequency.setValueAtTime(hz * (sad ? .94 : 1.12), start);
    reed.frequency.linearRampToValueAtTime(hz, start + .04);
    reed.frequency.linearRampToValueAtTime(hz * (sad ? .93 : .98), end);
    if (sad && last) {
      const vibrato = ctx.createOscillator();
      vibrato.frequency.value = 5;
      const depth = ctx.createGain();
      depth.gain.value = 4;
      vibrato.connect(depth).connect(reed.frequency);
      vibrato.start(start);
      vibrato.stop(end);
    }
    const bell = ctx.createBiquadFilter();
    bell.type = "lowpass";
    bell.Q.value = 3;
    bell.frequency.setValueAtTime(hz * 4, start);
    bell.frequency.exponentialRampToValueAtTime(hz * (sad ? 1.3 : 2.8), end);
    const volume = ctx.createGain();
    volume.gain.setValueAtTime(0, start);
    volume.gain.linearRampToValueAtTime(.085, start + .015);
    volume.gain.setValueAtTime(.085, end - .06);
    volume.gain.linearRampToValueAtTime(0, end);
    reed.connect(bell).connect(volume).connect(hornBus);
    reed.start(start);
    reed.stop(end);
  });
}
clownBrand.addEventListener("click", honk);
clownBrand.addEventListener("keydown", event => {
  if (appearance.design !== "clown" || !["Enter", " "].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) honk();
});

let palette;
function refreshTheme() {
  const root = document.documentElement;
  const dark = mode === "system" ? scheme.matches : mode === "dark";
  root.dataset.theme = dark ? "dark" : "light";
  $("theme").dataset.mode = mode;
  $("theme").title = `Theme: ${mode}. Choose appearance and design`;
  $("theme").setAttribute("aria-label", $("theme").title);
  if (appearance.design === "clown") {
    for (const name of ["honk", "trombone", ...laughs, ...sighs]) loadClip(name);
    clownBrand.setAttribute("role", "button");
    clownBrand.setAttribute("aria-label", "Honk the clown");
    clownBrand.tabIndex = 0;
  } else {
    for (const attr of ["role", "aria-label", "tabindex"]) clownBrand.removeAttribute(attr);
    hornBus?.gain.setTargetAtTime(0, hornContext.currentTime, .01);
    hornBus = null;
    stopClownAudio();
  }
  const styles = getComputedStyle(root);
  const token = name => styles.getPropertyValue("--" + name).trim();
  palette = {
    dark, stage: token("stage"), paper: token("paper"), shadow: token("shadow"),
    suspect: token("blue"), review: token("orange"), restored: token("green"),
    rule: token("red"), tag: token("tag-ink"), ink: Number(token("ink")), floor: Number(token("floor")),
    fills: new Map(),
  };
  draw();
  if (typeof plan3dTheme === "function") plan3dTheme(dark);
  const thumb = $("peek").querySelector("canvas");
  if (!$("peek").hidden && !thumb.hidden && state.focus !== null) drawThumb(thumb, state.focus);
}
picker.addEventListener("change", ({ target }) => {
  if (target.name === "theme") mode = target.value;
  else appearance.design = target.value;
  try { localStorage.setItem("daniclean:" + target.name, target.value); } catch { /* Session only. */ }
  refreshTheme();
});
// Keep drawing shortcuts out of the native popover, including Escape.
picker.addEventListener("keydown", event => event.stopPropagation());
picker.addEventListener("beforetoggle", event => {
  if (event.newState === "open") {
    for (const input of picker.querySelectorAll('[name="theme"]')) input.autofocus = input.checked;
  }
});
scheme.addEventListener("change", () => { if (mode === "system") refreshTheme(); });

let findingById = new Map();  // element id -> finding, current page
function refreshFindings() {
  const f = state.findings && state.findings[state.page];
  findingById = new Map(f ? f.findings.map((x) => [x.id, x]) : []);
}
function findingRGB(x) {
  return palette[ovId(x.id) === "keep" ? "restored" : x.level];
}
const rgba = (c, a) => `color-mix(in srgb, ${c} ${a * 100}%, transparent)`;

function removedRGB(e) {
  const f = findingById.get(e.id);
  if (f) return findingRGB(f);
  return ovId(e.id) === "drop" ? palette.review : palette.rule;
}

// Choices carried over from another sheet (or a recipe) are stored for the whole sheet:
// "sheetN:EL" for an element (Revit keeps an element's id on every sheet) and "sheetN:*~PART" for
// a layer. A choice made in the drawing itself ("VIEW:EL", "VIEW:*~PART") beats them.
const sheetPrefix = (n = state.page) => `sheet${n}`;
function sheetOv(id) { return state.overrides.get(`${sheetPrefix()}:${id.slice(id.indexOf(":") + 1)}`); }
function ovId(id) { return state.overrides.get(id) ?? sheetOv(id); }
function removed(e) {
  const o = ovId(e.id);
  return o ? o === "drop" : !!e.rule;
}

function segDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const L = dx * dx + dy * dy;
  let t = L ? ((px - x1) * dx + (py - y1) * dy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function hitTest(px, py) {
  if (!grid) return null;
  const tol = 6 / state.view.scale;
  const r = Math.ceil(tol / CELL);
  const cx = Math.floor(px / CELL), cy = Math.floor(py / CELL);
  let best = null, bestD = Infinity, bestArea = Infinity, bestItem = null;
  const seen = new Set();
  for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
    const list = grid.cells.get((cx + dx) + "," + (cy + dy));
    if (!list) continue;
    for (const s of list) {
      if (seen.has(s)) continue;
      seen.add(s);
      const ei = grid.segEl[s];
      const e = els[ei];
      const it = e.items[grid.segIt[s]];
      if (!state.showRemoved && it.gone && !(removed(e) && findingById.has(e.id)) && state.selected !== e.id) continue;
      const g = grid.segs;
      const d = segDist(px, py, g[4 * s], g[4 * s + 1], g[4 * s + 2], g[4 * s + 3]);
      if (d > tol) continue;
      // prefer the closest line; among (nearly) equally close ones, the smaller element
      if (d < bestD - 0.5 / state.view.scale || (Math.abs(d - bestD) <= 0.5 / state.view.scale && e.area < bestArea)) {
        best = ei; bestD = d; bestArea = e.area; bestItem = it;
      }
    }
  }
  hitItem = bestItem;
  return best;
}
let hitItem = null;  // item of the last hitTest

// ---------- drawing ----------
let raf = 0;
function draw() { if (!raf) raf = requestAnimationFrame(render); }

let lastBox = null;
// Size the canvas's pixel buffer to its box × the screen's pixel density. True if it changed.
// The density can change on its own (window dragged to another monitor, browser zoom), and then
// no ResizeObserver fires: a stale buffer would paint the plan scaled off from the pointer.
function fitBuffer() {
  const dpr = window.devicePixelRatio || 1;
  const r = canvas.getBoundingClientRect();
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  if (canvas.width === w && canvas.height === h) return false;
  canvas.width = w;
  canvas.height = h;
  // keep whatever was centred in view centred after the box changes size
  if (lastBox && state.data) {
    state.view.tx += (r.width - lastBox.width) / 2;
    state.view.ty += (r.height - lastBox.height) / 2;
  }
  lastBox = { width: r.width, height: r.height };
  return true;
}
function resize() { if (fitBuffer()) render(); }  // synchronously, so the buffer is never shown stretched
(function watchDensity() {
  const mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
  // the event can come before devicePixelRatio has its new value: look again next frame
  mq.addEventListener("change", () => requestAnimationFrame(() => { resize(); watchDensity(); }), { once: true });
})();
// backstop for browsers that don't report the change: check whenever the pointer is over the plan
let bufferDpr = window.devicePixelRatio || 1;
canvas.addEventListener("pointermove", () => {
  if ((window.devicePixelRatio || 1) !== bufferDpr) { bufferDpr = window.devicePixelRatio || 1; resize(); }
}, { passive: true, capture: true });

function gray(g) {
  const v = Math.round(palette.dark ? palette.ink * (1 - g) + palette.floor * g : 255 * g);
  return `rgb(${v},${v},${v})`;
}

// Original line colour; on dark paper, black and grays become light ink like the rest.
function inkColor(hex, g) {
  const n = parseInt(hex.slice(1), 16), r = n >> 16, gg = (n >> 8) & 255, b = n & 255;
  if (Math.max(r, gg, b) - Math.min(r, gg, b) < 12) return gray(g === null ? 0 : g);
  return hex;
}

// Invert luminance around mid-gray. White masks must exactly match the paper.
function paperFill(hex) {
  if (!palette.dark) return hex;
  if (hex === "#ffffff") return palette.paper;
  if (!palette.fills.has(hex)) {
    const rgb = parseInt(hex.slice(1), 16);
    const g = (0.299 * (rgb >> 16) + 0.587 * ((rgb >> 8) & 255) + 0.114 * (rgb & 255)) / 255;
    palette.fills.set(hex, gray(g));
  }
  return palette.fills.get(hex);
}

function render() {
  raf = 0;
  fitBuffer();
  const r = canvas.getBoundingClientRect();
  const dpr = r.width ? canvas.width / r.width : window.devicePixelRatio || 1;  // the buffer's own density
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = palette.stage;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (!state.data) return;
  const { scale, tx, ty } = state.view;
  const S = scale * dpr;
  // the sheet
  ctx.setTransform(S, 0, 0, S, tx * dpr, ty * dpr);
  ctx.fillStyle = palette.paper;
  ctx.shadowColor = palette.shadow; ctx.shadowBlur = 12;
  ctx.fillRect(0, 0, state.data.width, state.data.height);
  ctx.shadowBlur = 0;

  // visible area in page coords, to skip offscreen elements
  const vx0 = -tx / scale, vy0 = -ty / scale;
  const vx1 = vx0 + canvas.width / S, vy1 = vy0 + canvas.height / S;
  const hair = 0.7 / scale;
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  for (const { e: ei, item } of drawList) {
    const e = els[ei];
    const b = e.bbox;
    if (b && (b[2] < vx0 || b[0] > vx1 || b[3] < vy0 || b[1] > vy1)) continue;
    const rem = item.gone;
    const fnd = rem && removed(e) && findingById.get(e.id);
    if (fnd) {  // what a check result is about: drawn in its box colour, whatever the toggle says
      const c = findingRGB(fnd);
      const sel = state.selected === e.id;
      if (item.f && item.f !== "#ffffff") { ctx.fillStyle = rgba(c, sel ? 0.35 : 0.22); ctx.fill(item.path, item.eo ? "evenodd" : "nonzero"); }
      if (item.s !== null || !item.f) { ctx.strokeStyle = rgba(c, 0.95); ctx.lineWidth = Math.max(item.w, (sel ? 2.4 : 1.4) / scale); ctx.stroke(item.path); }
      continue;
    }
    if (rem && state.selected === e.id) {
      const c = removedRGB(e);
      if (item.f && item.f !== "#ffffff") { ctx.fillStyle = rgba(c, 0.3); ctx.fill(item.path, item.eo ? "evenodd" : "nonzero"); }
      if (item.s !== null || !item.f) { ctx.strokeStyle = rgba(c, 0.95); ctx.lineWidth = Math.max(item.w, 2.4 / scale); ctx.stroke(item.path); }
      continue;
    }
    if (rem && !state.showRemoved) continue;
    if (rem) {
      const manual = item.byPart || ovId(e.id) === "drop";
      const col = manual ? rgba(palette.review, 0.75) : rgba(palette.rule, 0.55);
      if (item.f && item.f !== "#ffffff") { ctx.fillStyle = manual ? rgba(palette.review, 0.18) : rgba(palette.rule, 0.15); ctx.fill(item.path, item.eo ? "evenodd" : "nonzero"); }
      if (item.s !== null) { ctx.strokeStyle = col; ctx.lineWidth = Math.max(item.w, hair); ctx.stroke(item.path); }
      continue;
    }
    const idc = p3.identify ? identifyStyle(e) : null;  // marking walls/doors/... for 3D
    if (idc) {
      if (item.f && item.f !== "#ffffff") { ctx.fillStyle = rgba(idc, 0.35); ctx.fill(item.path, item.eo ? "evenodd" : "nonzero"); }
      if (item.s !== null || !item.f) { ctx.strokeStyle = idc; ctx.lineWidth = Math.max(item.w, 1.2 / scale); ctx.stroke(item.path); }
      continue;
    }
    if (item.f) { ctx.fillStyle = state.showColors && item.f !== "#ffffff" ? item.f : paperFill(item.f); ctx.fill(item.path, item.eo ? "evenodd" : "nonzero"); }
    if (item.s !== null) { ctx.strokeStyle = state.showColors ? inkColor(item.color, item.s) : p3.identify ? gray(Math.max(item.s, 0.55)) : gray(item.s); ctx.lineWidth = Math.max(item.w, hair); ctx.stroke(item.path); }
  }

  // dimensions' measurements (the lines are drawn above, like any element)
  ctx.textBaseline = "alphabetic";
  for (const e of els) {
    if (!e.dim) continue;
    const b = e.bbox;
    if (b && (b[2] + 40 < vx0 || b[0] - 40 > vx1 || b[3] + 40 < vy0 || b[1] - 40 > vy1)) continue;
    const rem = removed(e);
    if (rem && !state.showRemoved && state.selected !== e.id) continue;
    ctx.fillStyle = !rem ? gray(0) : ovId(e.id) === "drop" ? rgba(palette.review, 0.8) : rgba(palette.rule, 0.6);
    for (const t of e.dim) {
      ctx.save();
      ctx.translate(t.x, t.y);
      ctx.rotate(-t.a * Math.PI / 180);
      ctx.font = `${t.h}px "Arial Narrow", "Helvetica Neue", Arial, sans-serif`;
      ctx.fillText(t.t, 0, 0);
      ctx.restore();
    }
  }

  // layer highlighted from the Layers list: blue where it's in the drawing, red where it was removed
  if (state.layerFocus) {
    const lf = state.layerFocus;
    ctx.lineWidth = 1.6 / scale;
    for (const gone of [false, true]) {
      const col = gone ? palette.rule : palette.suspect;
      ctx.strokeStyle = rgba(col, 0.9);
      ctx.fillStyle = rgba(col, 0.25);
      for (const { e: ei, item } of drawList) {
        // pieces of elements removed as a whole aren't this layer's doing: leave them out
        if ((item.pk !== lf && item.st !== lf) || !!item.gone !== gone || (gone && !item.byPart)) continue;
        const b = els[ei].bbox;
        if (b && (b[2] < vx0 || b[0] > vx1 || b[3] < vy0 || b[1] > vy1)) continue;
        if (item.s === null) ctx.fill(item.path, item.eo ? "evenodd" : "nonzero"); else ctx.stroke(item.path);
      }
    }
  }

  // focus highlight (from a sidebar row): the whole element, hidden layers included
  if (state.focus !== null && els[state.focus]) {
    ctx.strokeStyle = rgba(palette.suspect, 0.9);
    ctx.lineWidth = 2.2 / scale;
    for (const it of els[state.focus].items) ctx.stroke(it.path);
  }
  // hover highlight: exactly what a click would take out (or bring back)
  const hv = hoverTargets();
  if (hv) {
    ctx.strokeStyle = hv.restore ? rgba(palette.restored, 0.95) : rgba(palette.suspect, 0.95);
    ctx.lineWidth = 2.2 / scale;
    for (const [ei, it] of hv.items) {
      const b = els[ei].bbox;
      if (b && (b[2] < vx0 || b[0] > vx1 || b[3] < vy0 || b[1] > vy1)) continue;
      ctx.stroke(it.path);
    }
  }

  // hovered view outline (from the sidebar)
  if (state.hoverView) {
    const v = state.data.views.find((x) => x.id === state.hoverView);
    if (v && v.bbox) {
      ctx.setLineDash([6 / scale, 4 / scale]);
      ctx.strokeStyle = rgba(palette.suspect, 0.8); ctx.lineWidth = 1.5 / scale;
      ctx.strokeRect(v.bbox[0] - 6 / scale, v.bbox[1] - 6 / scale, v.bbox[2] - v.bbox[0] + 12 / scale, v.bbox[3] - v.bbox[1] + 12 / scale);
      ctx.setLineDash([]);
    }
  }

  // audit findings
  const f = state.findings && state.findings[state.page];
  if (f) {
    const fs = 11 / scale;
    ctx.font = `600 ${fs}px -apple-system, sans-serif`;
    ctx.textBaseline = "middle";
    for (const x of f.findings) {
      if (!x.bbox) continue;
      const c = findingRGB(x);
      const sel = state.selected === x.id;
      const pad = (sel ? 7 : 4) / scale;
      const bx = x.bbox[0] - pad, by = x.bbox[1] - pad, bw = x.bbox[2] - x.bbox[0] + 2 * pad, bh = x.bbox[3] - x.bbox[1] + 2 * pad;
      if (sel) {
        ctx.fillStyle = rgba(c, 0.07); ctx.fillRect(bx, by, bw, bh);
        ctx.strokeStyle = rgba(c, 0.25); ctx.lineWidth = 6 / scale; ctx.strokeRect(bx, by, bw, bh);
      } else ctx.setLineDash([4 / scale, 3 / scale]);
      ctx.strokeStyle = rgba(c, 0.95); ctx.lineWidth = (sel ? 2 : 1.3) / scale;
      ctx.strokeRect(bx, by, bw, bh);
      ctx.setLineDash([]);
      // number tag on the box corner, in the same colour as the box and the sidebar dot
      const label = String(x.number);
      const tw = ctx.measureText(label).width + 8 / scale, th = 15 / scale;
      ctx.fillStyle = rgba(c, 1);
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(bx, by - th, tw, th, 3 / scale) : ctx.rect(bx, by - th, tw, th);
      ctx.fill();
      ctx.fillStyle = palette.tag;
      ctx.fillText(label, bx + 4 / scale, by - th / 2);
    }
    ctx.textBaseline = "alphabetic";
  }

  // selected element that isn't a check result: halo box in its colour
  const si = state.selected !== null ? elById.get(state.selected) : undefined;
  if (si !== undefined && !findingById.has(state.selected) && els[si].bbox) {
    const e = els[si], b = e.bbox, c = removed(e) ? removedRGB(e) : ovId(e.id) === "keep" ? palette.restored : palette.suspect, pad = 7 / scale;
    ctx.fillStyle = rgba(c, 0.07); ctx.fillRect(b[0] - pad, b[1] - pad, b[2] - b[0] + 2 * pad, b[3] - b[1] + 2 * pad);
    ctx.strokeStyle = rgba(c, 0.25); ctx.lineWidth = 6 / scale; ctx.strokeRect(b[0] - pad, b[1] - pad, b[2] - b[0] + 2 * pad, b[3] - b[1] + 2 * pad);
    ctx.strokeStyle = rgba(c, 0.95); ctx.lineWidth = 2 / scale; ctx.strokeRect(b[0] - pad, b[1] - pad, b[2] - b[0] + 2 * pad, b[3] - b[1] + 2 * pad);
  }

  // box selection
  if (drag && drag.box) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const { x0, y0, x1, y1 } = drag.box;
    ctx.fillStyle = drag.restore ? rgba(palette.restored, 0.08) : rgba(palette.rule, 0.08);
    ctx.strokeStyle = drag.restore ? rgba(palette.restored, 0.9) : rgba(palette.rule, 0.9);
    ctx.lineWidth = 1;
    ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    ctx.strokeRect(Math.min(x0, x1) + 0.5, Math.min(y0, y1) + 0.5, Math.abs(x1 - x0), Math.abs(y1 - y0));
  }
}

function fit() {
  if (!state.data) return;
  const kept = els.filter((e) => e.bbox && !removed(e));
  let b;
  if (kept.length) {
    b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const e of kept) { b[0] = Math.min(b[0], e.bbox[0]); b[1] = Math.min(b[1], e.bbox[1]); b[2] = Math.max(b[2], e.bbox[2]); b[3] = Math.max(b[3], e.bbox[3]); }
  } else b = [0, 0, state.data.width, state.data.height];
  zoomTo(b, 40);
}

function zoomTo(b, pad = 80) {
  const r = canvas.getBoundingClientRect();
  const w = Math.max(b[2] - b[0], 1), h = Math.max(b[3] - b[1], 1);
  const scale = Math.min((r.width - 2 * pad) / w, (r.height - 2 * pad) / h);
  state.view.scale = Math.max(0.02, Math.min(scale, 200));
  state.view.tx = r.width / 2 - (b[0] + w / 2) * state.view.scale;
  state.view.ty = r.height / 2 - (b[1] + h / 2) * state.view.scale;
  draw();
}

function toPage(clientX, clientY) {
  const r = canvas.getBoundingClientRect();
  return [(clientX - r.left - state.view.tx) / state.view.scale, (clientY - r.top - state.view.ty) / state.view.scale];
}

// ---------- edits with undo ----------
function apply(changes, label) {
  // changes: [[id, newValue|null]]
  const batch = [];
  for (const [id, val] of changes) {
    const before = state.overrides.get(id) ?? null;
    if (before === val) continue;
    batch.push([id, before, val]);
    if (val === null) state.overrides.delete(id); else state.overrides.set(id, val);
  }
  if (!batch.length) return;
  state.history.push({ batch, label });
  state.future = [];
  edited();
  if (batch.some(([, before, after]) => after === "drop" || (before === "keep" && after === null))) {
    document.dispatchEvent(new Event("daniclean:removed"));
  }
}
function undo() {
  const h = state.history.pop(); if (!h) return;
  for (const [id, before] of h.batch) { if (before === null) state.overrides.delete(id); else state.overrides.set(id, before); }
  state.future.push(h); edited();
}
function redo() {
  const h = state.future.pop(); if (!h) return;
  for (const [id, , after] of h.batch) { if (after === null) state.overrides.delete(id); else state.overrides.set(id, after); }
  state.history.push(h); edited();
}
function edited() {
  recomputeGone();
  plan3dEdited();
  if (state.findings) state.findingsStale = true;
  renderSide(); draw(); saveLocal();
}

// toggling an element: back to the rules' decision if that flips it, otherwise an override
function toggleChange(e) {  // flip it; no override when that's what would happen anyway
  const want = !removed(e), s = sheetOv(e.id);
  const inherited = s ? s === "drop" : !!e.rule;
  return [e.id, want === inherited ? null : want ? "drop" : "keep"];
}

function clickMode() { return p3.identify ? "element" : state.clickMode; }
// Hatch patterns (a paving grid with speckle, say) are one element in the PDF. In Element mode
// a click on one takes only the kind of piece under the pointer: its lines, or its texture.
function shapeOf(it) { const m = it.pk.match(/\|(line|mark)$/); return m ? m[1] : "other"; }
function isPattern(e) {
  if (e.dim) return false;  // a dimension's ticks aren't a texture: it comes out whole
  if (e._pat === undefined) {
    let lines = 0, marks = 0;
    for (const x of e.items) { const sh = shapeOf(x); if (sh === "line") lines++; else if (sh === "mark") marks++; }
    e._pat = lines >= 2 && marks >= 24;
  }
  return e._pat;
}
// what one click on a pattern takes: lines of the clicked line's own colour and weight (a heavier
// border stays), or all of its texture
function sameKind(x, it) { return shapeOf(it) === "line" ? x.pk === it.pk : shapeOf(x) === shapeOf(it); }
function patternPick(e, it) { return !!it && !p3.identify && clickMode() === "element" && !removed(e) && shapeOf(it) !== "other" && isPattern(e); }
// remove / bring back one kind of piece of a pattern; the whole element once nothing would be left
function togglePatternPart(e, it0) {
  const want = !it0.gone;
  const rest = e.items.filter((x) => !sameKind(x, it0));
  if (want && rest.every((x) => x.gone)) {
    const clear = [...state.overrides.keys()].filter((k) => k.startsWith(e.id + "~")).map((k) => [k, null]);
    return [...clear, toggleChange(e)];
  }
  const seen = new Set(), out = [];
  for (const x of e.items) {
    if (!sameKind(x, it0) || seen.has(x.pk)) continue;
    seen.add(x.pk);
    out.push([`${e.id}~${x.pk}`, want === baseGone(e, x) && state.overrides.get(`${e.id}~${x.st}`) === undefined ? null : want ? "drop" : "keep"]);
  }
  return out;
}
// What a click at the hover point would act on: [[elementIndex, item]], and whether it restores.
// Only what you can see counts, unless "Show removed" is on.
function hoverTargets() {
  const ei = state.hover, it0 = state.hoverItem;
  if (ei === null || ei === undefined || !els[ei]) return null;
  const e = els[ei], mode = it0 ? clickMode() : "element";
  const seen = (x) => state.showRemoved || !x.gone || (removed(e) && findingById.has(e.id)) || state.selected === e.id;
  if (patternPick(e, it0)) return { restore: it0.gone, items: e.items.filter((x) => sameKind(x, it0) && (it0.gone || !x.gone)).map((x) => [ei, x]) };
  if (mode === "part") return { restore: it0.gone, items: e.items.filter((x) => x.pk === it0.pk && (it0.gone || !x.gone)).map((x) => [ei, x]) };
  const rem = removed(e);
  return { restore: rem, items: e.items.filter((x) => rem ? true : seen(x) && !x.gone).map((x) => [ei, x]) };
}
// one layer of one element: flip it, and drop the override when it matches what would happen anyway
function togglePart(e, it) {
  const want = !it.gone;
  const key = `${e.id}~${it.pk}`;
  return [key, want === baseGone(e, it) && state.overrides.get(`${e.id}~${it.st}`) === undefined ? null : want ? "drop" : "keep"];
}

// ---------- mouse ----------
let drag = null;
canvas.addEventListener("mousedown", (ev) => {
  if (!state.data) return;
  if (ev.button === 1 || ev.button === 0) {
    drag = { sx: ev.clientX, sy: ev.clientY, tx: state.view.tx, ty: state.view.ty, moved: false,
             boxMode: ev.button === 0 && ev.shiftKey, restore: ev.altKey, box: null };
    ev.preventDefault();
  }
});
window.addEventListener("mousemove", (ev) => {
  if (drag) {
    const dx = ev.clientX - drag.sx, dy = ev.clientY - drag.sy;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (!drag.moved) return;
    if (drag.boxMode) {
      const r = canvas.getBoundingClientRect();
      drag.box = { x0: drag.sx - r.left, y0: drag.sy - r.top, x1: ev.clientX - r.left, y1: ev.clientY - r.top };
    } else {
      canvas.classList.add("panning");
      state.view.tx = drag.tx + dx; state.view.ty = drag.ty + dy;
    }
    draw();
    return;
  }
  if (ev.target !== canvas || !state.data) return;
  const [px, py] = toPage(ev.clientX, ev.clientY);
  const h = hitTest(px, py);
  if (h !== state.hover || hitItem?.pk !== state.hoverItem?.pk) {
    state.hover = h; state.hoverItem = h === null ? null : hitItem; renderHover(); draw();
  }
});
window.addEventListener("mouseup", (ev) => {
  if (!drag) return;
  const d = drag; drag = null;
  canvas.classList.remove("panning");
  if (d.box) {
    const r = canvas.getBoundingClientRect();
    const [ax, ay] = toPage(d.box.x0 + r.left, d.box.y0 + r.top);
    const [bx, by] = toPage(d.box.x1 + r.left, d.box.y1 + r.top);
    const x0 = Math.min(ax, bx), x1 = Math.max(ax, bx), y0 = Math.min(ay, by), y1 = Math.max(ay, by);
    const inside = els.filter((e) => e.bbox && e.bbox[0] >= x0 && e.bbox[2] <= x1 && e.bbox[1] >= y0 && e.bbox[3] <= y1);
    if (p3.identify) { identifyAssign(inside.filter((e) => !removed(e))); draw(); return; }
    const changes = inside.filter((e) => d.restore ? removed(e) : !removed(e)).map(toggleChange);
    if (d.restore && !state.showRemoved && changes.length) toast(`Restored ${changes.length} element(s)`);
    apply(changes, d.restore ? "restore area" : "remove area");
    draw();
    return;
  }
  if (!d.moved && ev.button === 0 && ev.target === canvas) {
    const [px, py] = toPage(ev.clientX, ev.clientY);
    const h = hitTest(px, py);
    if (p3.identify) { if (h !== null) identifyAssign([els[h]]); return; }
    const mode = hitItem ? state.clickMode : "element";
    if (h !== null && patternPick(els[h], hitItem)) apply(togglePatternPart(els[h], hitItem), shapeOf(hitItem) === "line" ? "pattern lines" : "pattern texture");
    else if (h !== null && mode === "part") apply([togglePart(els[h], hitItem)], "layer of element");
    else if (h !== null) apply([toggleChange(els[h])], "click");
    if (h !== null) { state.hover = hitTest(px, py); state.hoverItem = state.hover === null ? null : hitItem; renderHover(); }
  }
});
canvas.addEventListener("wheel", (ev) => {
  if (!state.data) return;
  ev.preventDefault();
  const r = canvas.getBoundingClientRect();
  const mx = ev.clientX - r.left, my = ev.clientY - r.top;
  const k = Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015));
  const s2 = Math.max(0.02, Math.min(state.view.scale * k, 200));
  state.view.tx = mx - (mx - state.view.tx) * (s2 / state.view.scale);
  state.view.ty = my - (my - state.view.ty) * (s2 / state.view.scale);
  state.view.scale = s2;
  draw();
}, { passive: false });
canvas.addEventListener("mouseleave", () => { if (state.hover !== null) { state.hover = null; renderHover(); draw(); } });

window.addEventListener("keydown", (ev) => {
  if (ev.target.matches("input, select, textarea")) return;
  const mod = ev.metaKey || ev.ctrlKey;
  if (mod && ev.key.toLowerCase() === "z") { ev.preventDefault(); ev.shiftKey ? redo() : undo(); }
  else if (mod && ev.key.toLowerCase() === "y") { ev.preventDefault(); redo(); }
  else if (!mod && ev.key.toLowerCase() === "f") fit();
  else if (!mod && ev.key.toLowerCase() === "r") { $("showRemoved").checked = !$("showRemoved").checked; setShowRemoved(); }
  else if (!mod && ev.key.toLowerCase() === "g" && state.doc) { ev.preventDefault(); openPages(); }
  else if (ev.key === "PageDown") step(1);
  else if (ev.key === "PageUp") step(-1);
  else if (ev.key === "Escape") { $("dlmenu").hidden = true; if (state.selected) { state.selected = null; renderSide(); draw(); } }
});
// Keep the canvas pixel buffer the same size as its box. The box changes without any window
// resize when the sidebar appears, so watch the element itself; a mismatch stretches the drawing
// and puts it out of step with the pointer.
new ResizeObserver(resize).observe(canvas);
window.addEventListener("resize", resize);
$("side").addEventListener("scroll", hidePeek, { passive: true });

// ---------- sidebar ----------
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

const RULE_TEXT = {
  symbol: "small symbol", site: "colored site line", dashed: "dashed line", slope: "slope line",
  faint: "light reference line", outlier: "far from the building", manual: "removed by you", dimension: "dimension",
};

// ---------- layer names ----------
function colorName(hex) {
  const n = parseInt(hex, 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (d < 0.05) {
    if (l < 0.08) return "Black";
    if (l > 0.97) return "White";
    return l >= 0.75 ? "Light gray" : l >= 0.4 ? "Gray" : "Dark gray";
  }
  let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  const hue = h < 15 ? "red" : h < 40 ? "orange" : h < 65 ? "yellow" : h < 160 ? "green" : h < 195 ? "cyan"
    : h < 255 ? "blue" : h < 290 ? "purple" : h < 340 ? "pink" : "red";
  const tone = l > 0.85 ? "Pale " : l > 0.7 ? "Light " : l < 0.3 ? "Dark " : "";
  return tone ? tone + hue : hue[0].toUpperCase() + hue.slice(1);
}
function styleName(st) {
  const f = st.split("|");
  if (f[0] === "f") return `${colorName(f[1])} fill` + (f[1] === "ffffff" ? " (masks)" : "");
  return `${colorName(f[1])} · ${parseFloat(f[2])} pt` + (f[3] === "d" ? " · dashed" : "");
}
const SHAPE_TEXT = { line: "lines", mark: "small marks" };
function partName(pk) {
  const shape = pk.match(/\|(line|mark)$/);
  return styleName(styleOf(pk)) + (shape ? ` · ${SHAPE_TEXT[shape[1]]}` : "");
}
function swatchStyle(pk) {
  const f = pk.split("|");
  return f[0] === "f" ? `background:#${f[1]}` : `background:#${f[1]};height:${Math.max(1.5, Math.min(5, parseFloat(f[2]) * 4))}px`;
}

function renderHover() {
  const box = $("hoverinfo");
  const e = els[state.hover];
  if (!e) { box.innerHTML = "Hover over a line"; box.className = "muted"; return; }
  const o = ovId(e.id);
  const status = o === "drop" ? "removed by you" : o === "keep" ? "restored by you"
    : e.rule ? `removed: ${RULE_TEXT[e.rule] || e.rule}` : e.fixture ? "kept (small piece attached to the drawing)" : e.dim ? `kept (dimension: ${e.dim.slice(0, 3).map((t) => t.t).join(", ")}${e.dim.length > 3 ? "…" : ""})` : "kept";
  const b = e.bbox;
  const size = b ? `${(b[2] - b[0]).toFixed(1)} × ${(b[3] - b[1]).toFixed(1)} pt` : "";
  box.className = "";
  const it = state.hoverItem;
  const nPart = it ? e.items.filter((x) => x.pk === it.pk).length : 0;
  const status2 = e.partial ? `${status}, ${e.nGone} of ${e.items.length} pieces taken out by layers` : e.partKept ? `${status}, a layer brought back` : status;
  box.innerHTML = `<div class="kv"><span class="muted">Element</span><b>${esc(e.el)}</b>
    <span class="muted">Drawing</span><span>${esc(viewName(e.view))}</span>
    <span class="muted">Status</span><span>${esc(status2)}</span>
    <span class="muted">Size</span><span>${size}</span>
    ${it ? `<span class="muted">Layer</span><span><i class="swatch" style="${swatchStyle(it.pk)}"></i>${esc(partName(it.pk))}${nPart < e.items.length ? ` · ${nPart} of ${e.items.length} pieces` : ""}</span>` : ""}
    ${p3.identify ? `<span class="muted">3D</span><span><i class="swatch" style="background:${TYPES[typeOf(e)].color || "var(--muted)"}"></i>${esc(TYPES[typeOf(e)].label)}${p3.types.has(e.id) ? " (yours)" : " (guess)"}</span>` : ""}</div>
    <div class="muted" style="margin-top:6px">${p3.identify ? `Mark as ${esc(TYPES[p3.brush].label)}`
      : patternPick(e, it) ? `Click to ${it.gone ? "bring back" : "remove"} its ${shapeOf(it) === "line" ? "lines (the texture stays)" : "texture (the lines stay)"}${it.gone ? "" : ` · ${e.items.filter((x) => sameKind(x, it) && !x.gone).length.toLocaleString()} pieces`}`
      : !it || clickMode() === "element" ? `Click to ${removed(e) ? "restore" : "remove"} the element`
      : `Click to ${it.gone ? "restore" : "remove"} this layer`}</div>`;
}

function renderSide() {
  endRowHover();  // rows are about to be rebuilt; the hovered one may vanish without a mouseleave
  const d = state.data;
  $("undo").disabled = !state.history.length;
  $("redo").disabled = !state.future.length;
  if (!d) return;
  renderPager();

  // views
  const vbox = $("views");
  const REASON = { sheet: "title block / text only", table: "schedule or notes table", minor: "small drawing", unselected: "not selected" };
  vbox.innerHTML = d.views.filter((v) => v.skipped !== "sheet").map((v) => `
    <label class="row" data-view="${esc(v.id)}" title="Revit view ${esc(v.id)}">
      <input type="checkbox" ${v.output ? "checked" : ""}>
      <span class="grow">${esc(viewName(v.id))}<div class="sub">${[v.scale ? esc(v.scale.label) : "", v.output ? "" : esc(REASON[v.skipped] || v.skipped)].filter(Boolean).join(" · ") || "scale not found"}</div></span>
    </label>`).join("") || `<div class="muted">${d.revit ? "No drawings found" : "Whole page treated as one drawing"}</div>`;
  vbox.querySelectorAll(".row").forEach((row) => {
    const v = d.views.find((x) => x.id === row.dataset.view);
    row.addEventListener("mouseenter", () => { if (peekHold) return; state.hoverView = v.id; draw(); peekView(row, v); });
    row.addEventListener("mouseleave", () => { state.hoverView = null; draw(); hidePeek(); });
    row.querySelector("input").addEventListener("change", () => toggleView(row.dataset.view));
  });

  // changes (all pages)
  const ch = [...state.overrides.entries()];
  $("nchanges").textContent = ch.length || "";
  $("clearChanges").hidden = !ch.length;
  const cbox = $("changes");
  if (!ch.length) { cbox.className = "list muted"; cbox.textContent = "None"; }
  else {
    cbox.className = "list";
    const here = new Set(els.map((e) => e.id));
    // choices carried to other sheets: one row per layer (or per kind of element choice), not per sheet
    const rows = [], groups = new Map();
    for (const [id, v] of ch.slice().reverse()) {
      const m = id.match(/^sheet(\d+):(.+)$/);
      if (!m) { rows.push({ id, v }); continue; }
      const layer = m[2].startsWith("*~") ? m[2].slice(2) : null;
      const gk = `${layer ?? "el"}|${v}`;
      let g = groups.get(gk);
      if (!g) { groups.set(gk, g = { group: true, layer, v, keys: [], pages: new Set() }); rows.push(g); }
      g.keys.push(id); g.pages.add(+m[1]);
    }
    const pagesText = (set) => {
      const p = [...set].sort((a, b) => a - b);
      return `${p.length} sheet${p.length > 1 ? "s" : ""}: ${p.slice(0, 8).join(", ")}${p.length > 8 ? "…" : ""}${set.has(state.page) ? " (this one too)" : ""}`;
    };
    cbox.innerHTML = rows.map((r, ri) => {
      if (r.group) {
        const what = r.layer ? `${r.v === "drop" ? "Hid layer" : "Showed layer"} <i class="swatch" style="${swatchStyle(r.layer)}"></i>${esc(partName(r.layer))}`
          : `${r.v === "drop" ? "Removed" : "Restored"} ${((n) => `${n} element${n > 1 ? "s" : ""}`)(new Set(r.keys.map((k) => k.split(":")[1])).size)}`;
        return `<div class="row carried" data-ri="${ri}">
          <span class="dot ${r.v}"></span>
          <span class="grow">${what}<div class="sub">carried to ${esc(pagesText(r.pages))}</div></span>
          <button class="x" title="Undo this on all those sheets">✕</button>
        </div>`;
      }
      const { id, v } = r;
      const [target, part] = id.split("~");
      const vid = target.split(":")[0], el = target.split(":")[1];
      const where = el === "*" ? (state.data.views.some((x) => x.id === vid) ? "this page" : "another page")
        : here.has(target) ? "this page" : state.data.views.some((x) => x.id === vid) ? "drawing turned off" : "another page";
      const what = !part ? `${v === "drop" ? "Removed" : "Restored"} ${esc(el)}`
        : el === "*" ? `${v === "drop" ? "Hid layer" : "Showed layer"} <i class="swatch" style="${swatchStyle(part)}"></i>${esc(partName(part))}`
        : `${v === "drop" ? "Removed" : "Kept"} <i class="swatch" style="${swatchStyle(part)}"></i>${esc(partName(part))} of ${esc(el)}`;
      return `<div class="row" data-id="${esc(id)}" data-target="${esc(target)}">
        <span class="dot ${v}"></span>
        <span class="grow">${what}
          <div class="sub">${where} · ${esc(viewName(vid))}</div></span>
        <button class="x" title="Undo this change">✕</button>
      </div>`;
    }).join("");
    cbox.querySelectorAll(".row").forEach((row) => {
      if (row.classList.contains("carried")) {
        const g = rows[+row.dataset.ri];
        row.querySelector(".x").addEventListener("click", (ev) => { ev.stopPropagation(); apply(g.keys.map((k) => [k, null]), "revert"); });
        if (g.layer) { row.addEventListener("mouseenter", () => { if (peekHold) return; state.layerFocus = g.layer; draw(); }); row.addEventListener("mouseleave", endRowHover); }
        return;
      }
      const id = row.dataset.id;
      row.querySelector(".x").addEventListener("click", (ev) => { ev.stopPropagation(); apply([[id, null]], "revert"); });
      const target = row.dataset.target;
      if (target.endsWith(":*")) {  // a whole layer: hovering shows where it is
        const part = id.split("~")[1];
        row.addEventListener("mouseenter", () => { if (peekHold) return; state.layerFocus = part; draw(); });
        row.addEventListener("mouseleave", endRowHover);
        return;
      }
      row.addEventListener("click", () => selectElement(target));
      hoverElement(row, target);
    });
  }

  // findings
  const f = state.findings && state.findings[state.page];
  $("findings-sec").hidden = !state.findings;
  $("stale").hidden = !state.findingsStale;
  if (state.findings) {
    const fbox = $("findings");
    if (!f) fbox.innerHTML = `<div class="muted">Not checked.</div>`;
    else if (!f.findings.length) fbox.innerHTML = `<div class="muted">No issues found.</div>` + notes(f);
    else {
      fbox.innerHTML = notes(f) + f.findings.map((x) => {
        const kept = ovId(x.id) === "keep";
        return `<div class="row finding${state.selected === x.id ? " active" : ""}" data-id="${esc(x.id)}">
          <span class="dot ${kept ? "keep" : x.level}"></span>
          <span class="grow"><b>#${x.number}</b> ${x.level === "suspect" ? "Suspect" : "Review"} · ${esc(RULE_TEXT[x.rule] || x.rule)}
            <div class="why">${x.signals.map(esc).join("; ")}</div></span>
          <button class="btn">${kept ? "Undo" : "Restore"}</button>
        </div>`;
      }).join("");
      fbox.querySelectorAll(".finding").forEach((row) => {
        const id = row.dataset.id;
        row.querySelector(".btn").addEventListener("click", (ev) => {
          ev.stopPropagation();
          apply([[id, state.overrides.get(id) === "keep" ? null : "keep"]], "restore finding");
        });
        row.addEventListener("click", () => selectFinding(id));
        hoverElement(row, id);
      });
    }
  }

  renderLayers();
  renderRemoved();
}

// ---------- Layers: the page's linework grouped by how it is drawn ----------
function layerState(views, key) {  // "drop" if every view has it hidden, "keep" if none, else "mixed"
  const vals = views.map((v) => layerLookup(v, key) === "drop");
  return vals.every(Boolean) ? "drop" : vals.some(Boolean) ? "mixed" : "keep";
}
const TRASH = `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>`;
const UNDO = `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 5l-5 5 5 5M4 10h10q6 0 6 7"/></svg>`;
function layerButton(gone, what) {
  return gone ? `<button class="lbtn restore" title="Bring ${what} back">${UNDO}<span>Restore</span></button>`
    : `<button class="lbtn" title="Remove ${what} from this page" aria-label="Remove ${what}">${TRASH}</button>`;
}
function renderLayers() {
  const box = $("layers");
  const styles = new Map();  // style -> {n, gone, views:Set, parts: Map(pk -> [n, gone])}
  for (const e of els) {
    if (removed(e) && !e.partKept) continue;  // only what's in the drawing (or was, by layer)
    for (const it of e.items) {
      let L = styles.get(it.st);
      if (!L) styles.set(it.st, L = { n: 0, gone: 0, views: new Set(), parts: new Map(), order: [] });
      L.n++; if (it.gone) L.gone++;
      L.order.push(it.i);
      L.views.add(e.view);
      const P = L.parts.get(it.pk) || [0, 0];
      P[0]++; if (it.gone) P[1]++;
      L.parts.set(it.pk, P);
    }
  }
  if (!styles.size) { box.innerHTML = `<div class="muted">No linework</div>`; return; }
  // drawing order: the layer drawn last (on top) first, like a layer panel
  for (const L of styles.values()) { L.order.sort((a, b) => a - b); L.z = L.order[L.order.length >> 1]; }
  const list = [...styles.entries()].sort((a, b) => b[1].z - a[1].z);
  const fmt = (n) => n.toLocaleString();
  box.innerHTML = list.map(([st, L]) => {
    const views = [...L.views];
    const parts = [...L.parts.entries()].filter(([pk]) => pk !== st);
    const sub = parts.length > 1;
    const gone = L.gone === L.n;
    return `<div class="layer${gone ? " gone" : ""}" data-style="${esc(st)}" data-views="${esc(views.join(","))}">
      <div class="row">
        <i class="swatch" style="${swatchStyle(st)}"></i>
        <span class="grow" title="${esc(st.split("|")[0] === "f" ? "fill" : "stroke")} #${esc(st.split("|")[1])}"><span class="lname">${esc(styleName(st))}</span><div class="sub">#${esc(st.split("|")[1])} · ${fmt(L.n)} pieces${gone ? " · removed" : L.gone ? ` · ${fmt(L.gone)} removed` : ""}</div></span>
        ${sub ? `<button class="caret${state.openLayers.has(st) ? " open" : ""}" title="Lines and small marks separately" aria-label="Show lines and small marks"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg></button>` : ""}
        ${layerButton(gone, "this layer")}
      </div>
      ${sub && state.openLayers.has(st) ? `<div class="sublayers">${parts.sort((a, b) => b[1][0] - a[1][0]).map(([pk, [n, g]]) => `
        <div class="row${g === n ? " gone" : ""}" data-part="${esc(pk)}">
          <span class="grow"><span class="lname">${esc(SHAPE_TEXT[pk.split("|").pop()] || pk)}</span><div class="sub">${fmt(n)} pieces${g === n ? " · removed" : g ? ` · ${fmt(g)} removed` : ""}</div></span>
          ${layerButton(g === n, "these")}
        </div>`).join("")}</div>` : ""}
    </div>`;
  }).join("");
  // every per-element choice about this style (or one of its parts) in these views
  const elementKeys = (views, key) => [...state.overrides.keys()].filter((k) => {
    const [head, part] = k.split("~");
    return part && (part === key || part.startsWith(key + "|")) && views.some((v) => head.startsWith(v + ":") && head !== `${v}:*`);
  });
  box.querySelectorAll(".layer").forEach((div) => {
    const st = div.dataset.style, views = div.dataset.views.split(",");
    const top = div.querySelector(":scope > .row");
    top.querySelector(".lbtn").addEventListener("click", (ev) => {
      ev.stopPropagation();
      const show = div.classList.contains("gone");
      // a layer decides for all its pieces: clear finer choices for this style
      const changes = [];
      for (const v of views) {
        for (const k of state.overrides.keys()) if (k.startsWith(`${v}:*~${st}|`)) changes.push([k, null]);
        changes.push([`${v}:*~${st}`, show ? null : "drop"]);
      }
      if (show) {  // and what was carried to this sheet from another
        const sh = `${sheetPrefix()}:*~${st}`;
        for (const k of state.overrides.keys()) if (k === sh || k.startsWith(sh + "|")) changes.push([k, null]);
      }
      if (show) for (const k of elementKeys(views, st)) changes.push([k, null]);
      apply(changes, show ? "show layer" : "hide layer");
      toast(`${show ? "Brought back" : "Removed"} ${styleName(st)} on this page · Ctrl+Z to undo`);
    });
    top.addEventListener("mouseenter", () => { if (peekHold) return; state.layerFocus = st; draw(); });
    top.addEventListener("mouseleave", endRowHover);
    const sw = top.querySelector(".swatch");
    sw.addEventListener("mouseenter", () => { if (!peekHold) peekLayer(top, st); });
    sw.addEventListener("mouseleave", hidePeek);
    const caret = top.querySelector(".caret");
    if (caret) caret.addEventListener("click", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      if (state.openLayers.has(st)) state.openLayers.delete(st); else state.openLayers.add(st);
      renderLayers();
    });
    div.querySelectorAll(".sublayers .row").forEach((row) => {
      const pk = row.dataset.part;
      row.querySelector(".lbtn").addEventListener("click", (ev) => {
        ev.stopPropagation();
        const show = row.classList.contains("gone");
        const sh = `${sheetPrefix()}:*~`;
        const changes = views.map((v) => {
          const styleHidden = (state.overrides.get(`${v}:*~${st}`) ?? state.overrides.get(sh + st)) === "drop";
          return [`${v}:*~${pk}`, show === !styleHidden ? null : show ? "keep" : "drop"];
        });
        if (show && state.overrides.get(sh + pk) === "drop") changes.push([sh + pk, null]);
        if (show) for (const k of elementKeys(views, pk)) changes.push([k, null]);
        apply(changes, show ? "show layer" : "hide layer");
      });
      row.addEventListener("mouseenter", () => { if (peekHold) return; state.layerFocus = pk; draw(); });
      row.addEventListener("mouseleave", endRowHover);
    });
  });
}

// ---------- Removed: everything taken out on this page, grouped by reason ----------
const GROUP_TEXT = {
  manual: "Removed by you", layer: "Taken out by layers", symbol: "Small symbols", dashed: "Dashed lines", site: "Colored site lines",
  slope: "Slope lines", faint: "Light reference lines", outlier: "Far from the building", dimension: "Dimensions",
};
function sizeText(e) {
  const b = e.bbox;
  return b ? `${(b[2] - b[0]).toFixed(1)} × ${(b[3] - b[1]).toFixed(1)} pt` : "";
}
function reasonOf(e) { return e.partial ? "layer" : ovId(e.id) === "drop" ? "manual" : e.rule; }

// bring back the layers taken out of one element (its own part overrides go; layer-wide ones are
// overruled for this element only)
function restoreParts(e) {
  const changes = new Map();
  for (const it of e.items) {
    if (!it.gone) continue;
    for (const k of [`${e.id}~${it.pk}`, `${e.id}~${it.st}`]) if (state.overrides.get(k) === "drop") changes.set(k, null);
    if (layerLookup(e.view, it.pk) === "drop") changes.set(`${e.id}~${it.pk}`, "keep");
  }
  return [...changes.entries()];
}

function renderRemoved() {
  const gone = els.filter((e) => removed(e) || e.partial);
  $("removed-sec").hidden = !state.data;
  $("nremoved").textContent = gone.length || "";
  const box = $("removed");
  if (!gone.length) { box.innerHTML = `<div class="muted">None</div>`; return; }
  const groups = new Map();
  for (const e of gone) push(groups, reasonOf(e), e);
  const mine = (g) => g === "manual" || g === "layer";
  const order = [...groups.keys()].sort((a, b) => (mine(a) !== mine(b) ? (mine(a) ? -1 : 1) : groups.get(b).length - groups.get(a).length));
  box.innerHTML = order.map((g) => {
    const list = groups.get(g).slice().sort((a, b) => b.area - a.area);  // biggest first: most likely to matter
    return `<details data-group="${g}" ${state.openGroups.has(g) ? "open" : ""}>
      <summary><span class="dot ${g === "manual" ? "drop" : "rule"}"></span>${esc(GROUP_TEXT[g] || g)}<span class="n">${list.length}</span></summary>
      <div class="list">${list.map((e) => {
        const f = findingById.get(e.id);
        return `<div class="row el${state.selected === e.id ? " active" : ""}" data-id="${esc(e.id)}">
          <span class="dot ${f ? f.level : g === "manual" ? "drop" : "rule"}"></span>
          <span class="grow">${f ? `<b>#${f.number}</b> ` : ""}Element ${esc(e.el)}<div class="sub">${g === "layer" ? `${e.nGone} of ${e.items.length} pieces · ` : ""}${sizeText(e)} · ${esc(viewName(e.view))}</div></span>
          <button class="btn">${mine(g) ? "Undo" : "Restore"}</button>
        </div>`;
      }).join("")}</div>
    </details>`;
  }).join("");
  box.querySelectorAll("details").forEach((d) => d.addEventListener("toggle", () => {
    if (d.open) state.openGroups.add(d.dataset.group); else state.openGroups.delete(d.dataset.group);
  }));
  box.querySelectorAll(".row.el").forEach((row) => {
    const id = row.dataset.id;
    row.querySelector(".btn").addEventListener("click", (ev) => {
      ev.stopPropagation();
      const e = els[elById.get(id)];
      apply(e.partial ? restoreParts(e) : [toggleChange(e)], "restore");
      hidePeek();
    });
    row.addEventListener("click", () => selectElement(id));
    hoverElement(row, id);
  });
}

// ---------- hover card ----------
function placePeek(row) {
  const pk = $("peek");
  const side = $("side").getBoundingClientRect();
  const r = row.getBoundingClientRect();
  pk.style.left = `${side.right + 10}px`;
  pk.hidden = false;
  const h = pk.offsetHeight;
  pk.style.top = `${Math.max(56, Math.min(r.top + r.height / 2 - h / 2, window.innerHeight - h - 10))}px`;
}
function setPeek({ title, sub = "", foot = "", mode = "text" }) {
  const pk = $("peek");
  pk.querySelector(".peek-title").textContent = title;
  pk.querySelector(".peek-sub").textContent = sub;
  pk.querySelector(".peek-foot").textContent = foot;
  pk.classList.toggle("textonly", mode === "text");
  pk.querySelector("img").hidden = mode !== "img";
  pk.querySelector("canvas").hidden = mode !== "canvas";
  pk.querySelector(".peek-msg").textContent = "";
}
function hidePeek() { $("peek").hidden = true; }
let rowHoverFocus = false;  // state.focus was set by hovering a sidebar row
// After a click on a row's button the list is rebuilt and another row slides under the pointer;
// the browser then re-fires hover on it. Hold hover cards until the pointer really moves.
let peekHold = null;  // {x, y} of the click
$("side").addEventListener("click", (ev) => {
  if (ev.target.closest(".btn, .x")) { peekHold = { x: ev.clientX, y: ev.clientY }; endRowHover(); }
}, true);
window.addEventListener("mousemove", (ev) => {
  if (peekHold && Math.hypot(ev.clientX - peekHold.x, ev.clientY - peekHold.y) > 3) peekHold = null;
}, { passive: true });
function endRowHover() {
  hidePeek();
  if (rowHoverFocus) { rowHoverFocus = false; state.focus = null; draw(); }
  if (state.hoverView) { state.hoverView = null; draw(); }
  if (state.layerFocus) { state.layerFocus = null; draw(); }
}

// an <img> can't send headers: say where the upload is (and how it's split) in the address instead
function sourceQuery() {
  const src = state.source;
  if (!src || !src.blobUrl) return "";
  return `&src=${encodeURIComponent(src.blobUrl)}&name=${encodeURIComponent(state.doc.name)}` + (src.parts ? `&parts=${src.parts.join(",")}` : "");
}
function previewUrl(vid, page = state.page) {
  return `/api/docs/${state.doc.id}/pages/${page}/views/${encodeURIComponent(vid)}/preview.png?w=680${sourceQuery()}`;
}

// Thumbnails and previews load a couple at a time. A burst of requests gets spread over many
// server instances, and each new one first has to read the file from Blob storage (which has a
// monthly transfer allowance); a few at a time mostly reuse the instance that already has it.
const imgQueue = { busy: 0, todo: [], limit: 2 };
function queueImage(img, url) { imgQueue.todo.push({ img, url }); pumpImages(); }
function pumpImages() {
  while (imgQueue.busy < imgQueue.limit && imgQueue.todo.length) {
    const { img, url } = imgQueue.todo.shift();
    if (img.dataset.src && !img.isConnected) continue;  // a thumbnail whose grid was redrawn
    imgQueue.busy++;
    let done = false;
    const finish = () => { if (!done) { done = true; imgQueue.busy--; pumpImages(); } };
    img.addEventListener("load", finish, { once: true });
    img.addEventListener("error", finish, { once: true });
    setTimeout(finish, 30000);  // never let one stuck image hold up the rest
    img.src = url;
  }
}
const thumbsSeen = "IntersectionObserver" in window ? new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { thumbsSeen.unobserve(e.target); queueImage(e.target, e.target.dataset.src); }
}, { rootMargin: "300px" }) : null;
function lazyThumbs(root) {  // <img data-src> in root load once they're (nearly) in view
  root.querySelectorAll("img[data-src]").forEach((img) => (thumbsSeen ? thumbsSeen.observe(img) : queueImage(img, img.dataset.src)));
}
function peekView(row, v) {
  const REASON = { table: "Looks like a schedule or notes table, so it's left out", minor: "Small drawing, left out automatically", unselected: "Not selected" };
  setPeek({
    title: viewName(v.id),
    sub: [v.scale ? v.scale.label : "no scale found", `Revit view ${v.id}`].join(" · "),
    foot: v.output ? "In the output. Untick to leave it out." : `${REASON[v.skipped] || "Not in the output"}. Tick to add it.`,
    mode: "img",
  });
  const img = $("peek").querySelector("img"), msg = $("peek").querySelector(".peek-msg");
  const url = previewUrl(v.id);
  if (img.dataset.url !== url) {
    img.dataset.url = url;
    img.hidden = true; msg.textContent = "Loading preview…";
    img.onload = () => { if (img.dataset.url === url) { img.hidden = false; msg.textContent = ""; placePeek(row); } };
    img.onerror = () => { if (img.dataset.url === url) msg.textContent = "Preview not available"; };
    img.src = url;
  } else if (!img.complete) msg.textContent = "Loading preview…";
  placePeek(row);
}

function hoverElement(row, id) {
  row.addEventListener("mouseenter", () => {
    if (peekHold) return;
    const ei = elById.get(id);
    if (ei === undefined) {
      setPeek({ title: `Element ${id.split(":").pop()}`, sub: viewName(id.split(":")[0]), foot: "On another page, or in a drawing that's turned off." });
      placePeek(row);
      return;
    }
    state.focus = ei; rowHoverFocus = true; draw();
    const e = els[ei], f = findingById.get(e.id), rem = removed(e);
    const reason = reasonOf(e);
    const status = e.partial ? `Partly removed: ${e.nGone} of ${e.items.length} pieces (layers)` : !rem ? (ovId(e.id) === "keep" ? "Restored by you" : "Kept")
      : reason === "manual" ? "Removed by you" : `Removed: ${RULE_TEXT[reason] || reason}`;
    setPeek({
      title: f ? `#${f.number} ${f.level === "suspect" ? "Suspect" : "Review"} · ${status}` : status,
      sub: `Element ${e.el} · ${sizeText(e)} · ${viewName(e.view)}`,
      foot: f ? f.signals.join("; ") : rem ? "Click to zoom to it. Restore brings it back." : "Click to zoom to it.",
      mode: "canvas",
    });
    placePeek(row);
    drawThumb($("peek").querySelector("canvas"), ei);
  });
  row.addEventListener("mouseleave", endRowHover);
}

// what a layer holds: its pieces alone, framed to where they are, over a faint copy of the page
function peekLayer(row, key) {
  const mine = [];
  for (const de of drawList) if (de.item.st === key || de.item.pk === key) mine.push(de);
  if (!mine.length) return;
  const nGone = mine.filter((de) => de.item.gone).length;
  const nEls = new Set(mine.map((de) => de.e)).size;
  setPeek({
    title: key.includes("|line") || key.includes("|mark") ? partName(key) : styleName(key),
    sub: `${mine.length.toLocaleString()} piece${mine.length === 1 ? "" : "s"} in ${nEls.toLocaleString()} element${nEls === 1 ? "" : "s"}`,
    foot: nGone === mine.length ? "Removed from the page (shown in red). The bin brings it back."
      : nGone ? `Blue is on the plan; red (${nGone.toLocaleString()}) was removed.` : "Shown in blue. The bin removes it from the page.",
    mode: "canvas",
  });
  placePeek(row);
  drawLayerThumb($("peek").querySelector("canvas"), mine);
}
function drawLayerThumb(cv, mine) {
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth || 318, H = cv.clientHeight || 218;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  const c = cv.getContext("2d");
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.fillStyle = palette.paper; c.fillRect(0, 0, cv.width, cv.height);
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { item } of mine) for (const d of item.d || []) for (let k = 0; k + 1 < d.length; k += 2) {
    if (typeof d[k] !== "number") continue;
    b[0] = Math.min(b[0], d[k]); b[1] = Math.min(b[1], d[k + 1]); b[2] = Math.max(b[2], d[k]); b[3] = Math.max(b[3], d[k + 1]);
  }
  if (!isFinite(b[0])) for (const { e } of mine) { const eb = els[e].bbox; if (eb) { b[0] = Math.min(b[0], eb[0]); b[1] = Math.min(b[1], eb[1]); b[2] = Math.max(b[2], eb[2]); b[3] = Math.max(b[3], eb[3]); } }
  if (!isFinite(b[0])) return;
  const pad = Math.max(6, Math.max(b[2] - b[0], b[3] - b[1]) * 0.06);
  const r = [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
  const sc = Math.min(W / (r[2] - r[0]), H / (r[3] - r[1]));
  const cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2;
  c.setTransform(sc * dpr, 0, 0, sc * dpr, (W / 2 - cx * sc) * dpr, (H / 2 - cy * sc) * dpr);
  const vx0 = cx - W / 2 / sc, vx1 = cx + W / 2 / sc, vy0 = cy - H / 2 / sc, vy1 = cy + H / 2 / sc;
  c.lineCap = "round"; c.lineJoin = "round";
  const hair = 0.7 / sc;
  // the rest of the page, faint, for context
  c.strokeStyle = gray(0); c.globalAlpha = 0.2; c.lineWidth = hair;
  for (const { e: ei, item } of drawList) {
    if (item.gone || item.s === null) continue;
    const ob = els[ei].bbox;
    if (ob && (ob[2] < vx0 || ob[0] > vx1 || ob[3] < vy0 || ob[1] > vy1)) continue;
    c.stroke(item.path);
  }
  c.globalAlpha = 1;
  // the layer, bold enough to see even when it's thin or pale
  for (const { item } of mine) {
    const col = item.gone ? palette.rule : palette.suspect;
    if (item.f && item.s === null) { c.fillStyle = rgba(col, 0.45); c.fill(item.path, item.eo ? "evenodd" : "nonzero"); c.strokeStyle = rgba(col, 0.9); c.lineWidth = hair; c.stroke(item.path); continue; }
    c.strokeStyle = rgba(col, 0.95); c.lineWidth = Math.max(item.w, 1.3 / sc); c.stroke(item.path);
  }
}

// close-up of one element with what's around it, drawn from the page geometry
function drawThumb(cv, target) {
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth || 318, H = cv.clientHeight || 218;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  const c = cv.getContext("2d");
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.fillStyle = palette.paper; c.fillRect(0, 0, cv.width, cv.height);
  const e = els[target], b = e.bbox;
  if (!b) return;
  const size = Math.max(b[2] - b[0], b[3] - b[1], 4);
  const pad = Math.max(24, size * 0.9);
  const r = [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
  const sc = Math.min(W / (r[2] - r[0]), H / (r[3] - r[1]));
  const cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2;
  c.setTransform(sc * dpr, 0, 0, sc * dpr, (W / 2 - cx * sc) * dpr, (H / 2 - cy * sc) * dpr);
  const vx0 = cx - W / 2 / sc, vx1 = cx + W / 2 / sc, vy0 = cy - H / 2 / sc, vy1 = cy + H / 2 / sc;
  c.lineCap = "round"; c.lineJoin = "round";
  const hair = 0.8 / sc;
  for (const { e: ei, item } of drawList) {
    if (ei === target) continue;
    const o = els[ei], ob = o.bbox;
    if (ob && (ob[2] < vx0 || ob[0] > vx1 || ob[3] < vy0 || ob[1] > vy1)) continue;
    if (item.gone) {  // other removed things: a faint hint, so the context reads like the sheet
      if (item.s !== null) { c.strokeStyle = rgba(palette.rule, 0.22); c.lineWidth = Math.max(item.w, hair); c.stroke(item.path); }
      continue;
    }
    if (item.f) { c.fillStyle = paperFill(item.f); c.fill(item.path, item.eo ? "evenodd" : "nonzero"); }
    if (item.s !== null) { c.strokeStyle = gray(Math.max(item.s, 0.35)); c.lineWidth = Math.max(item.w, hair); c.stroke(item.path); }
  }
  const col = removed(e) ? removedRGB(e) : ovId(e.id) === "keep" ? palette.restored : palette.suspect;
  for (const it of e.items) {
    if (e.partial && it.gone) { c.strokeStyle = rgba(palette.review, 0.9); c.lineWidth = Math.max(it.w, 1.4 / sc); c.stroke(it.path); continue; }
    if (it.f && it.f !== "#ffffff") { c.fillStyle = rgba(col, 0.3); c.fill(it.path, it.eo ? "evenodd" : "nonzero"); }
    c.strokeStyle = rgba(col, 1); c.lineWidth = Math.max(it.w, 2 / sc); c.stroke(it.path);
  }
  const p2 = 5 / sc;
  c.setLineDash([4 / sc, 3 / sc]); c.strokeStyle = rgba(col, 0.8); c.lineWidth = 1.2 / sc;
  c.strokeRect(b[0] - p2, b[1] - p2, b[2] - b[0] + 2 * p2, b[3] - b[1] + 2 * p2);
  c.setLineDash([]);
}
function notes(f) {
  const n = (f.notes || []).map((x) => `<div class="muted" style="margin-bottom:4px">${esc(x)}</div>`).join("");
  return (f.broken ? `<div style="color:var(--red);margin-bottom:4px">The output has content that isn't in the source. Please report this file.</div>` : "") + n;
}

function selectFinding(id) { selectElement(id); }

function selectElement(id) {
  const ei = elById.has(id) ? elById.get(id) : -1;
  if (ei < 0) { toast("That element is on another page"); return; }
  state.selected = state.selected === id ? null : id;
  if (state.selected) {
    const b = els[ei].bbox;
    // zoom so the element fills a good part of the screen, with context around it
    if (b) { const m = Math.max(40, 0.6 * Math.max(b[2] - b[0], b[3] - b[1])); zoomTo([b[0] - m, b[1] - m, b[2] + m, b[3] + m]); }
  }
  renderSide(); draw();
}

function focusId(id) {
  const ei = els.findIndex((e) => e.id === id);
  if (ei < 0) { toast("That element is on another page"); return; }
  if (removed(els[ei]) && !state.showRemoved) { $("showRemoved").checked = true; setShowRemoved(); }
  const b = els[ei].bbox;
  if (b) zoomTo([b[0] - 40, b[1] - 40, b[2] + 40, b[3] + 40]);
  state.focus = ei; draw();
  setTimeout(() => { if (state.focus === ei) { state.focus = null; draw(); } }, 1500);
}

function toggleView(vid) {
  const d = state.data;
  const on = new Set(d.views.filter((v) => v.output).map((v) => v.id));
  if (on.has(vid)) on.delete(vid); else on.add(vid);
  if (!on.size) { toast("Keep at least one drawing"); renderSide(); return; }
  state.pageViews[state.page] = [...on].join(",");
  loadPage(state.page, { keepView: true });
}

function renderScaleNote() {
  const d = state.data, box = $("scalenote");
  if (!d || !box) return;
  if ($("scale").value !== "auto") { box.textContent = "Applies to all drawings."; return; }
  const out = d.views.filter((v) => v.output);
  const labels = [...new Set(out.filter((v) => v.scale).map((v) => v.scale.label))];
  const none = out.filter((v) => !v.scale).length;
  box.textContent = !labels.length ? "No scale found. Using the file’s most common scale or paper points."
    : `This page: ${labels.join(", ")}` + (none ? `; ${none} drawing(s) without one use the most common.` : "");
}

function setShowRemoved() { state.showRemoved = $("showRemoved").checked; state.hover = null; renderHover(); draw(); }

// ---------- server calls ----------
async function api(path, opts = {}, retried = false) {
  const src = state.source, doc = state.doc;
  if (src && src.blobUrl && doc && path.startsWith(`/api/docs/${doc.id}/`)) {
    // where the upload is in Blob storage, so any server instance can open it
    opts = { ...opts, headers: { ...(opts.headers || {}), "X-Daniclean-Source": src.blobUrl, "X-Daniclean-Name": encodeURIComponent(doc.name),
      ...(src.parts ? { "X-Daniclean-Parts": src.parts.join(",") } : {}) } };
  }
  const res = await fetch(path, opts);
  if (res.status === 401) { location.href = "/login?next=/"; throw new Error("Please sign in again."); }
  // 410: the server forgot this file (restart, or another serverless instance). Send it again
  // (same content, same id) and repeat the request once.
  if (res.status === 410 && !retried && state.source && path.includes(`/api/docs/${state.doc?.id}/`)) {
    const again = await sendSource(state.source);
    if (again.parts) state.source.parts = again.parts;
    return api(path, opts, true);
  }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch { /* not json */ }
    if (/PAYLOAD_TOO_LARGE/i.test(msg) || res.status === 413 && !/larger than/.test(msg))
      msg = "The result is too big for this host's response limit. Download a page at a time, or host daniclean with Docker.";
    throw new Error(msg);
  }
  return res;
}

// The PDF goes straight to the server, or, on Vercel, to private Blob storage first (Vercel
// functions only take 4.5 MB per request), and the server reads it from there.
let blobClient = null;
async function sendSource(src) {
  if (src.blobUrl) {
    return (await fetch("/api/docs", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ blob_url: src.blobUrl, name: src.name }) }).then(async (r) => {
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
      return r;
    })).json();
  }
  const fd = new FormData(); fd.append("file", src.file);
  return (await api("/api/docs", { method: "POST", body: fd }, true)).json();
}
async function prepareSource(file) {
  const up = state.config && state.config.upload;
  if (!up || up.mode !== "blob" || file.size <= up.direct_max) return { file, name: file.name };
  blobClient = blobClient || await import("/static/vendor/vercel-blob-client.js");
  busy(true, "Uploading… 0%");
  const safe = file.name.replace(/[^\w.\- ()]+/g, "_").slice(-120) || "sheet.pdf";
  const blob = await blobClient.upload(`daniclean/${safe}`, file, {
    access: "private", handleUploadUrl: "/api/blob", contentType: "application/pdf", multipart: file.size > 20 * 2 ** 20,
    onUploadProgress: (p) => busy(true, `Uploading… ${Math.round(p.percentage)}%`),
  });
  return { blobUrl: blob.url, name: file.name };
}
// The server also stores a big file in Blob storage as runs of pages ("parts", their last pages
// in src.parts), so a server instance that doesn't have the file reads only the pages it needs.
function partUrls(src) {
  if (!src || !src.parts || !src.docId) return [];
  const origin = new URL(src.blobUrl).origin;
  return src.parts.map((end, k) => `${origin}/daniclean/parts/${src.docId}/${(k ? src.parts[k - 1] : 0) + 1}-${end}.pdf`);
}
function forgetSource(src, keepParts = false) {  // drop the stored copies as soon as we're done with them
  if (src && src.blobUrl) fetch("/api/blob", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "delete", urls: [src.blobUrl, ...(keepParts ? [] : partUrls(src))] }) }).catch(() => {});
}
window.addEventListener("pagehide", () => forgetSource(state.source));

function busy(on, text = "Working…") { $("busy").hidden = !on; $("busytext").textContent = text; }
let toastTimer = 0;
function toast(msg, error = false, ms = 0) {
  const t = $("toast"); t.textContent = msg; t.className = "toast" + (error ? " error" : ""); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms || (error ? 6000 : 2500));
}

async function upload(file) {
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") { toast("Please choose a PDF file", true); return; }
  busy(true, "Uploading…");
  try {
    if (state.config && file.size > state.config.max_mb * 2 ** 20) throw new Error(`That file is larger than ${state.config.max_mb} MB`);
    const src = await prepareSource(file);
    busy(true, "Opening…");
    const doc = await sendSource(src);
    if (doc.parts) { src.parts = doc.parts; src.docId = doc.id; }
    // the same file again: its parts are the ones just stored
    forgetSource(state.source, !!(state.source && state.source.docId === doc.id));
    state.source = src;
    if (doc.labels) { pagesUI.doc = doc.id; pagesUI.labels = doc.labels; }
    state.doc = doc; state.page = 1; state.pageViews = {}; state.overrides = new Map();
    state.history = []; state.future = []; state.findings = null; state.findingsStale = false;
    state.empty = new Map(); state.showEmpty = false;
    plan3dDocChanged();
    const proj = await projectOpened(doc, file);
    if (projectRestore(proj)) {
      if (state.overrides.size) toast(`Opened "${proj.name}" with your ${state.overrides.size} change(s)`);
    } else if (restoreLocal()) projectSaveNow(false);  // edits saved before projects existed: carry them over
    renderProjectTitle();
    renderHelp();
    $("empty").hidden = true; $("side").hidden = false; $("tools").hidden = false; $("pager").hidden = false;
    $("clickmode").hidden = false;
    busy(true, "Looking for the drawings…");
    await scanEmpty(true);  // the first few pages, so an empty cover isn't the first thing shown
    let first = 1;
    while (first < doc.pages && state.empty.has(first)) first++;
    const last = proj && proj.state && proj.state.page;  // reopen where you left off
    if (last > 1 && last <= doc.pages && !state.empty.has(last)) first = last;
    else if (first > 1) toast(`Skipped ${first - 1} empty page(s): ${[...state.empty].filter(([n]) => n < first).map(([n, w]) => `page ${n} (${w})`).join(", ")}`, false, 5000);
    await loadPage(first);
    scanEmpty();
  } catch (err) { toast(err.message, true); }
  finally { busy(false); }
}

function query(n) {
  const p = new URLSearchParams({ views: state.pageViews[n] || "auto", symbol_size: state.settings.symbol_size, disable: state.settings.disable.join(",") });
  return p.toString();
}

async function loadPage(n, { keepView = false } = {}) {
  busy(true, `Reading page ${n}…`);
  try {
    const data = await (await api(`/api/docs/${state.doc.id}/pages/${n}?${query(n)}`)).json();
    state.page = n; state.data = data; state.hover = null; state.focus = null; state.selected = null;
    projectRememberPage();
    refreshFindings();
    for (const v of data.views) if (v.title) viewNames.set(v.id, v.title);
    prepare(data);
    if (data.warnings.length) toast(data.warnings.join(" "));
    renderSide(); renderHover(); renderScaleNote();
    plan3dPageChanged();
    if (!keepView) fit(); else draw();
    // warm the hover previews of this page's drawings (rendered once on the server, then cached)
    for (const v of data.views) if (v.skipped !== "sheet" && v.bbox) queueImage(new Image(), previewUrl(v.id, n));
  } catch (err) {
    if (/not on this page/.test(err.message) && state.pageViews[n]) {
      delete state.pageViews[n]; saveLocal();  // stale saved view choice: fall back to automatic
      busy(false);
      return loadPage(n, { keepView });
    }
    toast(err.message, true);
    if (/no longer open/.test(err.message)) resetToEmpty();
  } finally { busy(false); }
}

// ---------- pages (empty ones hidden) ----------
function pageVisible(n) { return state.showEmpty || !state.empty.has(n); }
function stepPage(from, dir) {
  for (let n = from + dir; n >= 1 && n <= state.doc.pages; n += dir) if (pageVisible(n)) return n;
  return null;
}
function gotoPage(n) { if (state.doc && n >= 1 && n <= state.doc.pages && n !== state.page) loadPage(n); }
function step(dir) { if (state.doc) { const n = stepPage(state.page, dir); if (n) gotoPage(n); } }
function contentPages() {  // pages worth exporting / checking: null means all
  if (!state.empty.size) return null;
  const out = [];
  for (let n = 1; n <= state.doc.pages; n++) if (!state.empty.has(n)) out.push(n);
  return out;
}
function renderPager() {
  if (!state.doc) return;
  const nEmpty = state.empty.size;
  $("pageinfo").innerHTML = `<button id="pagebtn" class="pagebtn" title="All pages: see them, or type a page number or sheet name (G)">Page <b>${state.page}</b> / ${state.doc.pages}</button>` + (nEmpty ? ` <button id="emptyToggle" class="linkish" title="${esc([...state.empty].map(([n, why]) => `Page ${n}: ${why}`).join("\n"))}">${state.showEmpty ? "hide" : ""} ${nEmpty} empty${state.showEmpty ? "" : " hidden"}</button>` : "")
    + (state.empty.has(state.page) ? ` <span class="tag">empty</span>` : "");
  $("prev").disabled = stepPage(state.page, -1) === null;
  $("next").disabled = stepPage(state.page, 1) === null;
  $("pagebtn").addEventListener("click", openPages);
  const g = $("pagegrid");  // empty pages found since the panel was built: mark them
  if (g.dataset.doc === state.doc.id && g.dataset.nempty !== String(nEmpty)) { if ($("pages").hidden) g.dataset.doc = ""; else buildPageGrid(); }
  if (!$("pages").hidden) markCurrentPage();
  const t = $("emptyToggle");
  if (t) t.addEventListener("click", () => {
    state.showEmpty = !state.showEmpty;
    renderPager();
    if (!pageVisible(state.page)) { const n = stepPage(state.page, 1) || stepPage(state.page, -1); if (n) gotoPage(n); }
  });
}

// ---------- all pages: thumbnails and sheet names; type a number or a name to go there ----------
const pagesUI = { doc: null, labels: null };
async function loadPageLabels() {
  if (pagesUI.doc !== state.doc.id) { pagesUI.doc = state.doc.id; pagesUI.labels = null; }
  if (!pagesUI.labels) {
    try { pagesUI.labels = (await (await api(`/api/docs/${state.doc.id}/labels`)).json()).labels || []; } catch { pagesUI.labels = []; }
  }
  return pagesUI.labels;
}
function thumbUrl(n) {
  return `/api/docs/${state.doc.id}/pages/${n}/thumb.png?w=260${sourceQuery()}`;
}
async function openPages() {
  if (!state.doc) return;
  const box = $("pages");
  box.hidden = false;
  $("pagejump").value = "";
  $("pagejump").focus();
  if ($("pagegrid").dataset.doc !== state.doc.id) buildPageGrid();
  markCurrentPage(true);
  await loadPageLabels();
  if (!box.hidden) { buildPageGrid(); markCurrentPage(true); }
}
function closePages() { $("pages").hidden = true; }
function buildPageGrid() {
  const grid = $("pagegrid"), labels = pagesUI.doc === state.doc.id && pagesUI.labels || [];
  grid.dataset.doc = state.doc.id;
  grid.dataset.nempty = String(state.empty.size);
  grid.dataset.named = labels.length ? "1" : "";
  let html = "";
  for (let n = 1; n <= state.doc.pages; n++) {
    const why = state.empty.get(n), name = labels[n - 1] || "";
    html += `<button class="pagecard${why ? " pempty" : ""}" data-n="${n}" title="${esc(`Page ${n}${name ? ": " + name : ""}${why ? ` (empty: ${why})` : ""}`)}">
      <span class="pthumb"><img decoding="async" alt="" data-src="${thumbUrl(n)}" onerror="this.remove()"></span>
      <span class="pmeta"><b>${n}</b><span class="pname">${esc(name || (why ? `empty: ${why}` : ""))}</span></span></button>`;
  }
  grid.innerHTML = html;
  lazyThumbs(grid);
  grid.querySelectorAll(".pagecard").forEach((c) => c.addEventListener("click", () => { closePages(); gotoPage(+c.dataset.n); }));
  filterPages();
}
function markCurrentPage(scroll = false) {
  const grid = $("pagegrid");
  grid.querySelectorAll(".pagecard.current").forEach((c) => c.classList.remove("current"));
  const cur = grid.querySelector(`.pagecard[data-n="${state.page}"]`);
  if (!cur) return;
  cur.classList.add("current");
  if (scroll) {  // scroll the grid only (scrollIntoView would also push the search box out of view)
    grid.scrollTop = cur.offsetTop - grid.offsetTop - grid.clientHeight / 2 + cur.offsetHeight / 2;
    grid.parentElement.scrollTop = 0;
  }
}
// a number goes to that page; anything else matches sheet names (and page numbers starting with it)
function pageMatches() {
  const q = $("pagejump").value.trim().toLowerCase(), labels = pagesUI.labels || [];
  const out = [];
  for (let n = 1; n <= state.doc.pages; n++) {
    if (!q || String(n).startsWith(q) || (labels[n - 1] || "").toLowerCase().includes(q)) out.push(n);
  }
  return out;
}
function filterPages() {
  const keep = new Set(pageMatches());
  const q = $("pagejump").value.trim();
  const exact = /^\d+$/.test(q) ? +q : null;
  let shown = 0;
  $("pagegrid").querySelectorAll(".pagecard").forEach((c) => {
    const n = +c.dataset.n;
    c.hidden = !keep.has(n); if (!c.hidden) shown++;
    c.classList.toggle("target", n === exact || (exact === null && q && n === [...keep][0]));
  });
  $("pagegrid").dataset.none = shown ? "" : "No page or sheet name matches";
}
$("pagejump").addEventListener("input", filterPages);
$("pagejump").addEventListener("keydown", (ev) => {
  ev.stopPropagation();
  if (ev.key === "Escape") { ev.preventDefault(); closePages(); return; }
  if (ev.key !== "Enter") return;
  const q = ev.target.value.trim();
  const n = /^\d+$/.test(q) ? +q : pageMatches()[0];
  if (!n || n < 1 || n > state.doc.pages) { toast(q ? `There's no page "${q}" (1 to ${state.doc.pages})` : "Type a page number"); return; }
  closePages(); gotoPage(n);
});
$("pagesclose").addEventListener("click", closePages);
$("pages").addEventListener("click", (ev) => { if (ev.target === $("pages")) closePages(); });
window.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && !$("pages").hidden) { closePages(); ev.stopPropagation(); } }, true);

// Find pages with nothing to clean, a few seconds of server time per request.
async function scanEmpty(firstOnly = false) {
  const token = ++state.scanToken;
  let start = 1;
  while (start && state.doc) {
    const docId = state.doc.id;
    let r;
    try { r = await (await api(`/api/docs/${docId}/empty?start=${start}&budget=${firstOnly ? 1.5 : 4}`)).json(); }
    catch { return; }
    if (token !== state.scanToken || !state.doc || state.doc.id !== docId) return;
    for (const [n, why] of Object.entries(r.empty)) state.empty.set(Number(n), why);
    start = r.next;
    if (firstOnly) return;
    renderPager();
    if (state.data && !pageVisible(state.page)) {  // the page on screen turned out empty
      const n = stepPage(state.page, 1) || stepPage(state.page, -1);
      if (n) { toast(`Skipped page ${state.page}: ${state.empty.get(state.page)}`); gotoPage(n); }
    }
  }
}

function requestBody(extra = {}) {
  const drop = [], keep = [], parts = {};
  for (const [id, v] of state.overrides) {
    if (id.includes("~")) parts[id] = v;
    else (v === "drop" ? drop : keep).push(id);
  }
  return {
    parts,
    page_views: Object.fromEntries(Object.entries(state.pageViews).map(([k, v]) => [String(k), v])),
    symbol_size: state.settings.symbol_size, disable: state.settings.disable, drop, keep, ...extra,
  };
}

// On Vercel a request may run for 5 minutes at most, so a big export or check is done a page
// at a time (several at once) and the parts are joined here in the browser.
function batches(pages) {
  const size = state.config && state.config.export_batch;
  const list = pages || Array.from({ length: state.doc.pages }, (_, i) => i + 1);
  if (!size || list.length <= size) return null;
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
async function inParallel(items, fn, limit = 4) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try { results[i] = await fn(items[i], i); }
      catch (err) {  // one retry: a part can land on a slow or freshly started server
        if (/Nothing left/.test(err.message)) { results[i] = null; continue; }
        try { results[i] = await fn(items[i], i); }
        catch (err2) { if (/Nothing left/.test(err2.message)) results[i] = null; else throw err2; }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
function exportPart(body) {
  return api(`/api/docs/${state.doc.id}/export`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}
function partNotes(res) {
  const n = res.headers.get("X-Planclean-Notes");
  return n ? decodeURIComponent(n) : "";
}

async function exportInParts(fmt, groups, body, progress) {
  let done = 0;
  const tick = () => progress(`${++done} / ${groups.length}`);
  const fetchPart = async (pages, extra = {}) => {
    const res = await exportPart({ ...body, ...extra, pages });
    const part = { pages, notes: partNotes(res), unit: res.headers.get("X-Planclean-Units"),
      width: parseFloat(res.headers.get("X-Planclean-Width") || "0"), factor: parseFloat(res.headers.get("X-Planclean-Factor") || "1"),
      data: fmt === "pdf" ? await res.arrayBuffer() : await res.text() };
    return part;
  };
  let parts;
  if (fmt === "dxf" && body.scale === "auto") {
    // every part must use the same unit, and drawings without a scale the same fallback: get the
    // first part that has a scale on its own, then ask for everything else in that unit
    parts = new Array(groups.length).fill(undefined);
    let first = -1;
    for (let i = 0; i < groups.length && first < 0; i++) {
      try { parts[i] = await fetchPart(groups[i]); } catch (err) { if (!/Nothing left/.test(err.message)) throw err; parts[i] = null; }
      tick();
      if (parts[i] && parts[i].unit !== "pt") first = i;
    }
    if (first >= 0) {
      const extra = { unit: parts[first].unit, fallback: parts[first].factor };
      const redo = groups.map((g, i) => i).filter((i) => i !== first && (parts[i] === undefined || (parts[i] && parts[i].unit === "pt")));
      const again = await inParallel(redo, async (i) => { const p = await fetchPart(groups[i], extra); tick(); return p; });
      redo.forEach((i, k) => { parts[i] = again[k]; });
    }
  } else {
    parts = await inParallel(groups, async (g) => { const p = await fetchPart(g); tick(); return p; });
  }
  parts = parts.filter(Boolean);
  if (!parts.length) throw new Error("Nothing left to export");
  progress("joining");
  const notes = [...new Set(parts.map((p) => p.notes).filter(Boolean))].join(" ");
  if (fmt === "pdf") return { blob: await joinPdfs(parts.map((p) => p.data)), unit: null, notes };
  return { blob: joinDxfs(parts), unit: parts[0].unit, notes };
}

let pdfLib = null;
async function joinPdfs(buffers) {
  pdfLib = pdfLib || await import("/static/vendor/pdf-lib.js");
  const { PDFDocument, PDFName } = pdfLib;
  const out = await PDFDocument.create({ updateMetadata: false });
  let options = null;
  for (const buf of buffers) {
    const src = await PDFDocument.load(buf, { updateMetadata: false });
    options = options || src.getInfoDict().get(PDFName.of("PlancleanOptions"));
    for (const page of await out.copyPages(src, src.getPageIndices())) out.addPage(page);
  }
  if (options) out.getInfoDict().set(PDFName.of("PlancleanOptions"), options);
  out.setProducer("planclean");
  return new Blob([await out.save({ useObjectStreams: true })], { type: "application/pdf" });
}

function joinDxfs(parts) {
  // every part is an R12 DXF of LINE entities starting at x = 0: keep the first one's header and
  // move each next part's lines right by the widths before it
  const START = "0\r\nSECTION\r\n2\r\nENTITIES\r\n", END = "0\r\nENDSEC\r\n0\r\nEOF";
  const chunks = [];
  let offset = 0;
  parts.forEach((p, i) => {
    const a = p.data.indexOf(START), b = p.data.lastIndexOf(END);
    if (a < 0 || b < 0) throw new Error("A part of the DXF came back broken. Please try again.");
    if (i === 0) chunks.push(p.data.slice(0, a + START.length));
    const body = p.data.slice(a + START.length, b);
    const dx = offset;
    chunks.push(dx ? body.replace(/\r\n(1[01])\r\n(-?\d+(?:\.\d+)?)\r\n/g, (_, code, v) => `\r\n${code}\r\n${(parseFloat(v) + dx).toFixed(4)}\r\n`) : body);
    offset += p.width;
  });
  chunks.push(END + "\r\n");
  return new Blob(chunks, { type: "application/dxf" });
}

function saveFile(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

async function download() {
  const fmt = document.querySelector("input[name=fmt]:checked").value;
  if (fmt === "dae") { $("dlmenu").hidden = true; exportDae($("daeview").value); return; }
  const pages = document.querySelector("input[name=dlpages]:checked").value === "this" ? [state.page] : contentPages();
  $("dlmenu").hidden = true;
  const what = fmt === "dxf" ? "Building DXF…" : "Building PDF…";
  busy(true, what);
  try {
    const body = requestBody({ format: fmt, pages, split: $("split").checked, keep_colors: $("keepColors").checked, scale: $("scale").value });
    const groups = batches(pages);
    let blob, name, unit, notes;
    if (groups) {
      ({ blob, unit, notes } = await exportInParts(fmt, groups, body, (p) => busy(true, p === "joining" ? `${what} joining the parts` : `${what} ${p} parts`)));
      const stem = state.doc.name.replace(/\.[^.]*$/, "").replace(/[^\w\- .()]+/g, "_").trim() || "sheet";
      name = fmt === "dxf" ? `${stem} - plan (${unit}).dxf` : `${stem} - plan.pdf`;
    } else {
      const res = await exportPart(body);
      blob = await res.blob();
      const m = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get("Content-Disposition") || "");
      name = m ? decodeURIComponent(m[1]) : `plan.${fmt}`;
      unit = res.headers.get("X-Planclean-Units"); notes = partNotes(res);
    }
    saveFile(blob, name);
    const unitText = { in: "inches", mm: "millimetres", pt: "paper points" }[unit];
    toast(`Downloaded ${name}` + (unitText ? ` (units: ${unitText})` : "") + (notes ? `. ${notes}` : ""), false, notes ? 9000 : 3500);
  } catch (err) { toast(err.message, true); }
  finally { busy(false); }
}

// Checked a page at a time, each part only knows its own pages. The check of a whole set also
// flags an element removed on one page while the same element, at a similar size, is kept on
// another: apply that here, then sort and number the findings as the whole-set check would.
const KEPT_ELSEWHERE = "the same Revit element, at a similar size, is kept in another view";
function joinChecks(pages) {
  const kept = new Map();  // element id -> [[page/view key, size], ...]
  for (const p of pages) for (const [el, list] of Object.entries(p.kept || {})) kept.set(el, (kept.get(el) || []).concat(list));
  pages.sort((a, b) => a.page - b.page);
  let number = 0;
  for (const p of pages) {
    const all = p.findings.concat(p.maybe || []);
    for (const f of all) {
      const t = f.twin;
      if (!t || f.level === "suspect") continue;
      if ((kept.get(t.el) || []).some(([key, ext]) => key !== t.key && Math.abs(ext - t.extent) <= 0.3 * t.extent)) {
        f.score += 3; f.level = f.score >= 3 ? "suspect" : f.score >= 2 ? "review" : "ok";
        const at = f.signals[0] && f.signals[0].startsWith("removed, but no rule") ? 1 : 0;
        f.signals = [...f.signals.slice(0, at), KEPT_ELSEWHERE, ...f.signals.slice(at)];
      }
    }
    p.findings = all.filter((f) => f.level !== "ok").sort((a, b) => b.score - a.score || a.seq - b.seq);
    for (const f of p.findings) f.number = ++number;
    delete p.maybe; delete p.kept;
  }
  return pages;
}

async function check() {
  const what = "Checking every page for things that shouldn't have been removed…";
  busy(true, what);
  try {
    const audit = async (pages, twins = false) => (await api(`/api/docs/${state.doc.id}/audit`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(requestBody({ pages, twins })),
    })).json();
    const groups = batches(contentPages());
    let res;
    if (groups) {
      let done = 0;
      const parts = (await inParallel(groups, async (g) => { const r = await audit(g, true); busy(true, `${what} ${++done} / ${groups.length}`); return r; })).filter(Boolean);
      res = { warnings: [...new Set(parts.flatMap((r) => r.warnings))], pages: joinChecks(parts.flatMap((r) => r.pages)) };
    } else res = await audit(contentPages());
    state.findings = Object.fromEntries(res.pages.map((p) => [p.page, p]));
    state.findingsStale = false;
    state.selected = null;
    refreshFindings();
    const n = res.pages.reduce((a, p) => a + p.findings.filter((x) => x.level === "suspect").length, 0);
    const r = res.pages.reduce((a, p) => a + p.findings.filter((x) => x.level === "review").length, 0);
    toast(n || r ? `${n} suspect, ${r} to review (blue / orange boxes)` : "Nothing looks wrongly removed");
    renderSide(); draw();
  } catch (err) { toast(err.message, true); }
  finally { busy(false); }
}

const typeKeys = "1–9, 0, −";
const shortcuts = {
  plan: [
    ["Click", "remove / restore"], ["Shift+drag", "remove area"], ["Alt+Shift+drag", "restore area"],
    ["Drag", "pan"], ["Wheel", "zoom"], ["F", "fit"], ["R", "show removed"],
    ["Ctrl+Z", "undo"], ["Ctrl+Shift+Z", "redo"],
  ],
  identify: [
    ["Click", "mark as chosen type"], ["Shift+drag", "mark area"],
    [typeKeys, "pick type"], ["Esc", "back to 3D"],
  ],
  orbit: [
    ["Drag", "orbit"], ["Right-drag", "pan"], ["Wheel", "zoom"], ["WASD", "fly"], ["Q / E", "down / up"],
    ["Click", "select"], ["Shift+click", "add to selection"],
  ],
};

function renderHelp(context = "plan", hasSelection = false) {
  const bar = $("help");
  bar.hidden = !state.doc || context === "walk";
  if (bar.hidden) return;
  const items = [...shortcuts[context]];
  if (context === "orbit") {
    if (hasSelection) items.push([typeKeys, "re-type"], ["Del", "leave out"]);
    items.push(["Esc", hasSelection ? "clear selection" : "close 3D"]);
  }
  $("helpItems").innerHTML = items.map(([key, label]) =>
    `<span><kbd>${key}</kbd> ${label}</span>`).join(" ");
}

function foldHelp(folded) {
  $("helpItems").hidden = folded;
  const button = $("helpToggle");
  button.setAttribute("aria-expanded", String(!folded));
  button.title = folded ? "Show shortcuts" : "Hide shortcuts";
  button.setAttribute("aria-label", button.title);
}
const helpPreference = "daniclean:helpfolded";
let helpFolded = false;
try { helpFolded = localStorage.getItem(helpPreference) === "1"; } catch { /* Session only. */ }
foldHelp(helpFolded);
$("helpToggle").onclick = () => {
  foldHelp(!$("helpItems").hidden);
  try { localStorage.setItem(helpPreference, $("helpItems").hidden ? "1" : "0"); } catch { /* Session only. */ }
};

function resetToEmpty() {
  $("help").hidden = true;
  state.scanToken++; state.empty = new Map();
  state.doc = null; state.data = null; els = []; drawList = []; grid = null;
  PROJECTS.current = null; PROJECTS.savedAt = 0; renderStartRecent();
  $("empty").hidden = false; $("side").hidden = true; $("tools").hidden = true; $("pager").hidden = true;
  $("clickmode").hidden = true;
  $("docname").textContent = ""; draw();
}

// Edits are autosaved into the file's project (projects.js). Before projects, they were kept in
// localStorage under the file's name: still read, once, so that work isn't lost.
function localKey() { return state.doc ? `planclean:${state.doc.name}:${state.doc.pages}` : null; }
function saveLocal() { projectSaveSoon(); }
function restoreLocal() {
  const k = localKey(); if (!k) return false;
  try {
    const s = JSON.parse(localStorage.getItem(k) || "null");
    if (!s) return false;
    state.overrides = new Map(s.overrides || []); state.pageViews = s.pageViews || {};
    state.settings = { ...state.settings, ...(s.settings || {}) };
    if (state.overrides.size) toast(`Restored ${state.overrides.size} earlier change(s) for this file`);
    syncSettingsUI();
    return true;
  } catch { return false; }
}

// ---------- settings ----------
function syncSettingsUI() {
  $("symbolSize").value = state.settings.symbol_size;
  document.querySelectorAll("#rules input").forEach((cb) => { cb.checked = !state.settings.disable.includes(cb.value); });
}
function buildSettings() {
  const names = { symbol: "Small symbols", site: "Site lines", dashed: "Dashed lines", slope: "Slope lines", faint: "Light ref. lines", outlier: "Stray bits", fixture: "Keep attached bits", dimension: "Keep dimensions" };
  $("rules").innerHTML = [...state.config.rules, ...state.config.guards].map((r) =>
    `<label title="${r === "fixture" ? "Keep small pieces fastened to the drawing (mullions, door hardware, sinks, door swings); floating symbols still go" : r === "dimension" ? "Keep the drawing's dimensions and their measurements (you need them to scale the plan); click one to remove it" : `Remove ${names[r]}`}"><input type="checkbox" value="${r}" checked> ${names[r] || r}</label>`).join("");
  const SCALE_TEXT = { auto: "Auto: each drawing's own scale", paper: "Paper size (points)" };
  $("scale").innerHTML = state.config.scales.map((s) => `<option value="${esc(s)}">${esc(SCALE_TEXT[s] || s)}</option>`).join("");
  $("scale").value = "auto";
  $("scale").addEventListener("change", renderScaleNote);
  let t = 0;
  const changed = () => { clearTimeout(t); t = setTimeout(() => { saveLocal(); if (state.doc) loadPage(state.page, { keepView: true }); }, 350); };
  $("symbolSize").addEventListener("input", () => { const v = parseFloat($("symbolSize").value); if (v >= 0) { state.settings.symbol_size = v; changed(); } });
  document.querySelectorAll("#rules input").forEach((cb) => cb.addEventListener("change", () => {
    state.settings.disable = [...document.querySelectorAll("#rules input")].filter((x) => !x.checked).map((x) => x.value);
    changed();
  }));
}

// ---------- wiring ----------
$("file").addEventListener("change", (ev) => { upload(ev.target.files[0]); ev.target.value = ""; });
$("prev").addEventListener("click", () => step(-1));
$("next").addEventListener("click", () => step(1));
$("undo").addEventListener("click", undo);
$("redo").addEventListener("click", redo);
$("fit").addEventListener("click", fit);
$("showRemoved").addEventListener("change", setShowRemoved);
document.querySelectorAll("#clickmode button").forEach((b) => b.addEventListener("click", () => {
  state.clickMode = b.dataset.mode;
  document.querySelectorAll("#clickmode button").forEach((x) => x.classList.toggle("on", x === b));
  renderHover(); draw();
}));
$("showColors").addEventListener("change", () => { state.showColors = $("showColors").checked; draw(); });
$("check").addEventListener("click", check);
$("download").addEventListener("click", (ev) => { ev.stopPropagation(); $("dlmenu").hidden = !$("dlmenu").hidden; if (!$("dlmenu").hidden) syncFormat(); });
$("dlmenu").addEventListener("click", (ev) => ev.stopPropagation());
document.addEventListener("click", () => ($("dlmenu").hidden = true));
function syncFormat() {  // show the menu rows that apply to the chosen format
  const fmt = document.querySelector("input[name=fmt]:checked").value;
  document.querySelectorAll(".dxf-only").forEach((x) => (x.hidden = fmt !== "dxf"));
  document.querySelectorAll(".pdf-only").forEach((x) => (x.hidden = fmt !== "pdf"));
  document.querySelectorAll(".flat-only").forEach((x) => (x.hidden = fmt === "dae"));
  document.querySelectorAll(".dae-only").forEach((x) => (x.hidden = fmt !== "dae"));
  $("dlgo").disabled = false;
  if (fmt === "dae" && typeof fillDaeViews === "function") fillDaeViews();
}
document.querySelectorAll("input[name=fmt]").forEach((r) => r.addEventListener("change", syncFormat));
try { $("daecolors").checked = localStorage.getItem("daniclean:daecolors") !== "0"; } catch { /* Session only. */ }
$("daecolors").addEventListener("change", () => { try { localStorage.setItem("daniclean:daecolors", $("daecolors").checked ? "1" : "0"); } catch { /* Session only. */ } });
$("dlgo").addEventListener("click", download);
$("clearChanges").addEventListener("click", () => apply([...state.overrides.keys()].map((id) => [id, null]), "clear"));

const stage = $("stage");
["dragenter", "dragover"].forEach((t) => stage.addEventListener(t, (ev) => { ev.preventDefault(); $("empty").classList.add("over"); }));
["dragleave", "drop"].forEach((t) => stage.addEventListener(t, (ev) => { ev.preventDefault(); $("empty").classList.remove("over"); }));
stage.addEventListener("drop", (ev) => upload(ev.dataTransfer.files[0]));

(async function init() {
  refreshTheme();
  resize();
  try {
    state.config = await (await api("/api/config")).json();
    $("logout").hidden = !state.config.signed_in;
    buildSettings();
  } catch (err) { toast("Can't reach the daniclean server: " + err.message, true); }
})();
