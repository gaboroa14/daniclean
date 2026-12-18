"use strict";
// daniclean 3D: say what each element is (wall, door, window, furniture...), give the types a
// height, and walk through the result. Shares globals with app.js (state, els, draw, ...).

const TYPES = {
  wall: { label: "Wall", color: "#3b82f6", key: "1" },
  lowwall: { label: "Low wall / parapet", color: "#06b6d4", key: "2" },
  column: { label: "Column", color: "#6366f1", key: "3" },
  window: { label: "Window", color: "#0ea5e9", key: "4" },
  door: { label: "Door", color: "#f59e0b", key: "5" },
  glass: { label: "Glass / storefront", color: "#14b8a6", key: "6" },
  counter: { label: "Counter", color: "#a855f7", key: "7" },
  furniture: { label: "Furniture", color: "#ec4899", key: "8" },
  tall: { label: "Tall cabinet / shelving", color: "#8b5cf6", key: "9" },
  floor: { label: "Floor lines (flat)", color: null, key: "0" },
  hidden: { label: "Leave out", color: "#94a3b8", key: "-" },
};
// Each design can recolour the types (--t-wall, ...) and the 3D scene (--v3-sky, ...); these are
// the default design's values, and what's used if a token is missing.
const TYPE_DEFAULTS = Object.fromEntries(Object.entries(TYPES).map(([t, d]) => [t, d.color]));
function syncTypeColors() {
  for (const [t, d] of Object.entries(TYPES)) if (TYPE_DEFAULTS[t]) d.color = cssColor(`--t-${t}`, TYPE_DEFAULTS[t]);
}
function look3d(dark) {
  syncTypeColors();
  return {
    sky: cssColor("--v3-sky", dark ? "#1a1e25" : "#e9edf2"),
    ground: cssColor("--v3-ground", dark ? "#2a2f37" : "#fbfbf9"),
    line: cssColor("--v3-line", dark ? "#9aa3ad" : "#6b6f76"),
    edge: cssColor("--v3-edge", dark ? "#0d0f12" : "#50545b"),
    colors: Object.fromEntries(Object.entries(TYPES).filter(([, d]) => d.color).map(([t, d]) => [t, d.color])),
  };
}
syncTypeColors();
// heights are kept in feet; the panel can show them in cm
const CM = 30.48;
const EYE_RATIO = 0.936;  // eye height / stature
const DEFAULT_HEIGHTS = { wall: 10, lowwall: 3.5, column: 10, door: 7, sill: 3, head: 7, glass: 9, counter: 3, furniture: 2.5, tall: 7, person: 170 / CM };
const HEIGHT_ROWS = [
  ["wall", "Walls & columns"], ["lowwall", "Low walls"], ["door", "Doors"], ["sill", "Window sill"], ["head", "Window head"],
  ["glass", "Glass / storefront"], ["counter", "Counters"], ["furniture", "Furniture"], ["tall", "Tall cabinets"], ["person", "Person (walk)"],
];

const p3 = {
  types: new Map(),     // element id -> type you chose (on top of the automatic guess)
  auto: new Map(),      // element id -> automatic guess, per page
  heights: { ...DEFAULT_HEIGHTS },
  scale: "auto",        // "auto" (each drawing's own) or a label from the scale list
  view: null,           // drawing shown in 3D
  brush: "wall",
  viewer: null,
  open: false,
  loading: null,
  units: "ft",
};
try {
  const h = JSON.parse(localStorage.getItem("daniclean:heights") || "null");
  if (h) { delete h.eye; Object.assign(p3.heights, h); }  // "eye" was the old walk setting; it's a person's height now
  p3.units = localStorage.getItem("daniclean:units") === "cm" ? "cm" : "ft";
} catch { /* defaults */ }

// ---------- units ----------
const SCALE_FT = (label) => {  // feet per PDF point for a scale label like 1/8" = 1'-0" or 1:100
  let m = /^([\d\s/]+)"\s*=\s*1'-0"$/.exec(label);
  if (m) {
    const inch = m[1].trim().split(/\s+/).reduce((a, t) => a + (t.includes("/") ? t.split("/")[0] / t.split("/")[1] : Number(t)), 0);
    return 1 / 72 / inch;  // 1 pt = 1/72 in of paper; inch of paper = 1 ft
  }
  m = /^1:(\d+)$/.exec(label);
  if (m) return (25.4 / 72) * Number(m[1]) / 304.8;
  return null;
};
function feetPerPt(view) {
  if (p3.scale !== "auto") return SCALE_FT(p3.scale);
  const sc = view && view.scale;
  if (sc && sc.unit === "in") return sc.per_pt / 12;
  if (sc && sc.unit === "mm") return sc.per_pt / 304.8;
  // no scale on this drawing: the most common one on the page, else 1/8" = 1'-0"
  const others = state.data.views.filter((v) => v.scale && v.output);
  if (others.length) return feetPerPt(others[0]);
  return SCALE_FT('1/8" = 1\'-0"');
}
function scaleText(view) {
  if (p3.scale !== "auto") return p3.scale;
  if (view && view.scale) return view.scale.label;
  return "no scale on the sheet: assumed " + (state.data.views.find((v) => v.scale && v.output)?.scale.label || '1/8" = 1\'-0"');
}

// ---------- what is what ----------
function hexLum(hex) {
  const n = parseInt(hex.slice(1), 16);
  return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}
function solidFill(it) { return it.f && it.f !== "#ffffff" && hexLum(it.f) < 0.9; }
function polyArea(d) {
  let a = 0;
  for (let k = 0; k + 3 < d.length; k += 2) a += d[k] * d[k + 3] - d[k + 2] * d[k + 1];
  a += d[d.length - 2] * d[1] - d[0] * d[d.length - 1];
  return Math.abs(a / 2);
}
function segsOf(items) {  // straight segments [x1, y1, x2, y2] in page points
  const out = [];
  for (const it of items) for (const d of it.d) for (let k = 2; k < d.length; k += 2) out.push([d[k - 2], d[k - 1], d[k], d[k + 1]]);
  return out;
}

function guessType(e) {
  const view = state.data.views.find((v) => v.id === e.view);
  const k = feetPerPt(view);
  const items = e.items.filter((it) => !it.gone);
  if (!items.length) return "hidden";
  // Revit's poche: cut walls and columns are filled solid
  const fillFt2 = items.filter(solidFill).reduce((a, it) => a + it.d.reduce((b, d) => b + polyArea(d), 0), 0) * k * k;
  if (fillFt2 > 0.4) {
    const b = e.bbox, w = (b[2] - b[0]) * k, h = (b[3] - b[1]) * k;
    return Math.max(w, h) < 3.5 && Math.min(w, h) > 0.6 ? "column" : "wall";
  }
  const marks = items.filter((it) => it.pk.endsWith("|mark")).length;
  if (marks > 0.6 * items.length) return "floor";  // hatch and texture
  const b = e.bbox, w = (b[2] - b[0]) * k, h = (b[3] - b[1]) * k, big = Math.max(w, h), small = Math.min(w, h);
  const curved = items.some((it) => it.c);
  const segs = segsOf(items).map((s) => ({ s, len: Math.hypot(s[2] - s[0], s[3] - s[1]) * k }));
  const longest = segs.reduce((a, x) => (x.len > a.len ? x : a), { len: 0 });
  // door: a swing arc and a leaf about as long as the arc's radius
  if (curved && big >= 1.5 && big <= 5 && big / Math.max(small, 0.1) < 2.2 && longest.len >= 0.6 * big) return "door";
  if (!longest.len) return "floor";
  // window: thin strip of parallel lines, wall-thick, a few feet long
  const th = Math.atan2(longest.s[3] - longest.s[1], longest.s[2] - longest.s[0]);
  const u = [Math.cos(th), Math.sin(th)], n = [-u[1], u[0]];
  let t0 = Infinity, t1 = -Infinity, s0 = Infinity, s1 = -Infinity;
  for (const { s } of segs) for (const [x, y] of [[s[0], s[1]], [s[2], s[3]]]) {
    const t = x * u[0] + y * u[1], q = x * n[0] + y * n[1];
    t0 = Math.min(t0, t); t1 = Math.max(t1, t); s0 = Math.min(s0, q); s1 = Math.max(s1, q);
  }
  const L = (t1 - t0) * k, T = (s1 - s0) * k;
  const parallel = segs.filter(({ s, len }) => len >= 0.8 * L && Math.abs(Math.sin(Math.atan2(s[3] - s[1], s[2] - s[0]) - th)) < 0.03).length;
  if (!curved && L >= 1.5 && L <= 14 && T >= 0.15 && T <= 1.3 && parallel >= 2) return "window";
  // wall drawn as two parallel faces without poche
  const longSegs = segs.filter((x) => x.len >= 2);
  if (longSegs.length >= 2 && pairedShare(longSegs, k) > 0.6) return "wall";
  return "floor";
}
function pairedShare(segs, k) {
  let paired = 0, total = 0;
  for (const a of segs) {
    total += a.len;
    const th = Math.atan2(a.s[3] - a.s[1], a.s[2] - a.s[0]), n = [-Math.sin(th), Math.cos(th)];
    if (segs.some((b) => b !== a && Math.abs(Math.sin(Math.atan2(b.s[3] - b.s[1], b.s[2] - b.s[0]) - th)) < 0.03 && (() => {
      const d = Math.abs((b.s[0] - a.s[0]) * n[0] + (b.s[1] - a.s[1]) * n[1]) * k;
      return d >= 0.15 && d <= 1.6;
    })())) paired += a.len;
  }
  return total ? paired / total : 0;
}
function typeOf(e) {
  const t = p3.types.get(e.id);
  if (t) return t;
  if (!p3.auto.has(e.id)) p3.auto.set(e.id, guessType(e));
  return p3.auto.get(e.id);
}

// ---------- the plan, coloured by type (identify mode) ----------
function identifyStyle(e) {  // stroke colour for an element while identifying, or null = normal
  const t = typeOf(e), c = TYPES[t].color;
  if (t === "hidden") return rgba(c, 0.35);
  return c;
}
function identifyAssign(list) {
  if (!list.length) return;
  const brush = p3.brush;
  const allSame = list.every((e) => p3.types.get(e.id) === brush);
  for (const e of list) {
    if (allSame) p3.types.delete(e.id);  // clicking again goes back to the automatic guess
    else if (brush === p3.auto.get(e.id)) p3.types.delete(e.id);
    else p3.types.set(e.id, brush);
  }
  saveTypes(); renderTypebar(); draw(); renderHover();
}

// ---------- scene ----------
function buildScene(vid) {
  const view = state.data.views.find((v) => v.id === vid);
  const k = feetPerPt(view), H = p3.heights;
  const list = els.filter((e) => e.view === vid && e.items.some((it) => !it.gone));
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  for (const e of list) if (e.bbox) { bx0 = Math.min(bx0, e.bbox[0]); by0 = Math.min(by0, e.bbox[1]); bx1 = Math.max(bx1, e.bbox[2]); by1 = Math.max(by1, e.bbox[3]); }
  const cx = (bx0 + bx1) / 2, cy = (by0 + by1) / 2;
  const P = (x, y) => [(x - cx) * k, (y - cy) * k];
  const prisms = [], panels = [], lines = [], wallSegs = [];
  const flat = (items) => { for (const s of segsOf(items)) { const a = P(s[0], s[1]), b = P(s[2], s[3]); lines.push(a[0], a[1], b[0], b[1]); } };
  const ringsOf = (it) => it.d.filter((d) => d.length >= 6).map((d) => { const r = []; for (let q = 0; q < d.length; q += 2) r.push(P(d[q], d[q + 1])); return r; });
  const closed = (d) => d.length >= 8 && Math.hypot(d[0] - d[d.length - 2], d[1] - d[d.length - 1]) * k < 0.05;
  const counts = {};

  for (const e of list) {
    const t = typeOf(e);
    counts[t] = (counts[t] || 0) + 1;
    if (t === "hidden") continue;
    const items = e.items.filter((it) => !it.gone);
    if (t === "wall" || t === "lowwall" || t === "column") {
      const top = t === "lowwall" ? H.lowwall : H.wall, mat = t;
      const fills = items.filter(solidFill);
      if (fills.length) for (const it of fills) prisms.push({ rings: ringsOf(it), base: 0, top, mat });
      else for (const s of segsOf(items)) wallSegs.push({ a: P(s[0], s[1]), b: P(s[2], s[3]), top, mat });
    } else if (t === "window") {
      const ob = orientedBox(segsOf(items).map((s) => [P(s[0], s[1]), P(s[2], s[3])]).flat());
      if (!ob) continue;
      const T = Math.max(ob.T, 0.3), ring = (sOff) => rect(ob, T, sOff);
      prisms.push({ rings: [ring(0)], base: 0, top: H.sill, mat: "wall" });
      panels.push({ a: ob.mid0, b: ob.mid1, base: H.sill, top: H.head, thick: 0.08, mat: "window" });
      if (H.wall > H.head) prisms.push({ rings: [ring(0)], base: H.head, top: H.wall, mat: "wall" });
      // frame lines at sill height read like a window from above
      prisms.push({ rings: [rect(ob, T, 0)], base: H.sill - 0.15, top: H.sill, mat: "counter" });
    } else if (t === "door") {
      flat(items);  // the swing stays on the floor
      for (const it of items) if (!it.c) for (const s of segsOf([it])) {
        if (Math.hypot(s[2] - s[0], s[3] - s[1]) * k >= 1.2) panels.push({ a: P(s[0], s[1]), b: P(s[2], s[3]), base: 0, top: H.door, thick: 0.15, mat: "door" });
      }
    } else if (t === "glass") {
      for (const s of segsOf(items)) if (Math.hypot(s[2] - s[0], s[3] - s[1]) * k >= 0.4) panels.push({ a: P(s[0], s[1]), b: P(s[2], s[3]), base: 0, top: H.glass, thick: 0.08, mat: "glass" });
    } else if (t === "counter" || t === "furniture" || t === "tall") {
      const top = H[t];
      let solid = false;
      for (const it of items) {
        const rings = it.d.filter((d) => (it.f || closed(d)) && polyArea(d) * k * k >= 0.3)
          .map((d) => { const r = []; for (let q = 0; q < d.length; q += 2) r.push(P(d[q], d[q + 1])); return r; });
        if (rings.length) { prisms.push({ rings, base: 0, top, mat: t }); solid = true; }
      }
      if (!solid) {  // open outlines: a box over the element's footprint
        const ob = orientedBox(segsOf(items).map((s) => [P(s[0], s[1]), P(s[2], s[3])]).flat());
        if (ob && ob.L > 0.3) prisms.push({ rings: [rect(ob, Math.max(ob.T, 0.3), 0)], base: 0, top, mat: t });
      }
    } else flat(items);
  }
  pairWalls(wallSegs, prisms, panels);
  const pts = [];
  for (const p of prisms) for (const r of p.rings) for (const q of r) pts.push(q);
  for (let i = 0; i < lines.length; i += 2) pts.push([lines[i], lines[i + 1]]);
  for (const p of panels) pts.push(p.a, p.b);
  const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1]);
  const bounds = pts.length ? [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)] : [-10, -10, 10, 10];
  return { prisms, panels, lines, bounds, eye: H.person * EYE_RATIO, counts, k };
}

function orientedBox(pts) {  // pts: [[x, z], ...] -> long axis box
  if (pts.length < 2) return null;
  let best = null, bl = 0;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const l = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    if (l > bl) { bl = l; best = [pts[i], pts[i + 1]]; }
  }
  if (!best) return null;
  const th = Math.atan2(best[1][1] - best[0][1], best[1][0] - best[0][0]);
  const u = [Math.cos(th), Math.sin(th)], n = [-u[1], u[0]];
  let t0 = Infinity, t1 = -Infinity, s0 = Infinity, s1 = -Infinity;
  for (const [x, z] of pts) {
    const t = x * u[0] + z * u[1], s = x * n[0] + z * n[1];
    t0 = Math.min(t0, t); t1 = Math.max(t1, t); s0 = Math.min(s0, s); s1 = Math.max(s1, s);
  }
  const sm = (s0 + s1) / 2, at = (t, s) => [u[0] * t + n[0] * s, u[1] * t + n[1] * s];
  return { u, n, t0, t1, s0, s1, sm, L: t1 - t0, T: s1 - s0, mid0: at(t0, sm), mid1: at(t1, sm), at };
}
function rect(ob, T, off) {
  const s0 = ob.sm - T / 2 + off, s1 = ob.sm + T / 2 + off;
  return [ob.at(ob.t0, s0), ob.at(ob.t1, s0), ob.at(ob.t1, s1), ob.at(ob.t0, s1)];
}

// Walls drawn as two faces: fill between each face and its nearest parallel partner.
function pairWalls(segs, prisms, panels) {
  const S = segs.map((s) => {
    const dx = s.b[0] - s.a[0], dz = s.b[1] - s.a[1], len = Math.hypot(dx, dz);
    const u = [dx / len, dz / len], n = [-u[1], u[0]];
    return { ...s, len, u, n, th: ((Math.atan2(dz, dx) % Math.PI) + Math.PI) % Math.PI };
  }).filter((s) => s.len >= 0.4);
  const done = new Set(), paired = new Set();
  for (let i = 0; i < S.length; i++) {
    const A = S[i];
    let best = null;
    for (let j = 0; j < S.length; j++) {
      if (j === i) continue;
      const B = S[j];
      if (Math.abs(Math.sin(B.th - A.th)) > 0.03) continue;
      const d = (B.a[0] - A.a[0]) * A.n[0] + (B.a[1] - A.a[1]) * A.n[1];
      if (Math.abs(d) < 0.15 || Math.abs(d) > 1.6) continue;
      const tb0 = (B.a[0] - A.a[0]) * A.u[0] + (B.a[1] - A.a[1]) * A.u[1];
      const tb1 = (B.b[0] - A.a[0]) * A.u[0] + (B.b[1] - A.a[1]) * A.u[1];
      const lo = Math.max(0, Math.min(tb0, tb1)), hi = Math.min(A.len, Math.max(tb0, tb1));
      if (hi - lo < 0.4) continue;
      if (!best || Math.abs(d) < Math.abs(best.d)) best = { j, d, lo, hi };
    }
    if (!best) continue;
    paired.add(i); paired.add(best.j);
    const key = Math.min(i, best.j) + ":" + Math.max(i, best.j) + ":" + best.lo.toFixed(2);
    if (done.has(key)) continue;
    done.add(key);
    const at = (t, s) => [A.a[0] + A.u[0] * t + A.n[0] * s, A.a[1] + A.u[1] * t + A.n[1] * s];
    prisms.push({ rings: [[at(best.lo, 0), at(best.hi, 0), at(best.hi, best.d), at(best.lo, best.d)]], base: 0, top: A.top, mat: A.mat });
  }
  S.forEach((s, i) => { if (!paired.has(i) && s.len >= 0.6) panels.push({ a: s.a, b: s.b, base: 0, top: s.top, thick: 0.3, mat: s.mat }); });
}

// ---------- UI ----------
function drawingsForThreeD() {
  return state.data.views.filter((v) => v.output && els.some((e) => e.view === v.id && e.items.some((it) => !it.gone)));
}
async function open3D() {
  if (!state.data) return;
  const views = drawingsForThreeD();
  if (!views.length) { toast("Nothing on this page to build in 3D"); return; }
  if (!p3.view || !views.some((v) => v.id === p3.view)) p3.view = views[0].id;
  exitIdentify(false);
  p3.open = true;
  mark3dButton();
  $("view3d").hidden = false;
  $("clickmode").hidden = true;
  renderPanel3d();
  try {
    if (!p3.viewer) {
      busy(true, "Loading 3D…");
      const mod = await (p3.loading = p3.loading || import("/static/viewer3d.js"));
      const look = look3d(palette.dark);
      p3.viewer = mod.createViewer($("v3canvas"), { dark: palette.dark, paint: p3.paint !== false, look,
        colors: { ...look.colors }, onStatus: (t) => { p3.status = t; const el = $("v3status"); if (el) el.textContent = t; } });
    }
    p3.viewer.start();
    rebuild3d();
  } catch (err) { toast("3D isn't available here: " + err.message, true); close3D(); }
  finally { busy(false); }
}
function close3D() {
  p3.open = false;
  mark3dButton();
  $("view3d").hidden = true;
  if (state.doc && !p3.identify) $("clickmode").hidden = false;
  if (p3.viewer) p3.viewer.stop();
}
function rebuild3d() {
  if (!p3.viewer || !p3.open) return;
  const desc = buildScene(p3.view);
  p3.lastCounts = desc.counts;
  p3.viewer.show(desc);
  renderPanel3d();
}
let rebuildTimer = 0;
function rebuildSoon() { clearTimeout(rebuildTimer); rebuildTimer = setTimeout(rebuild3d, 250); }

function renderPanel3d() {
  const views = drawingsForThreeD();
  const view = state.data.views.find((v) => v.id === p3.view);
  const counts = p3.lastCounts || {};
  const scaleOpts = ["auto", ...state.config.scales.filter((s) => s !== "auto" && s !== "paper")];
  const mode = p3.viewer ? p3.viewer.mode : "orbit";
  $("v3panel").innerHTML = `
    <div class="v3head"><b>3D view</b><button id="v3close" class="x" title="Back to the plan (Esc)">✕</button></div>
    <label class="stack">Drawing
      <select id="v3view">${views.map((v) => `<option value="${esc(v.id)}" ${v.id === p3.view ? "selected" : ""}>${esc(viewName(v.id))}</option>`).join("")}</select></label>
    <label class="stack">Scale
      <select id="v3scale">${scaleOpts.map((s) => `<option value="${esc(s)}" ${s === p3.scale ? "selected" : ""}>${s === "auto" ? "From the sheet" : esc(s)}</option>`).join("")}</select></label>
    <div class="note">${esc(scaleText(view))}</div>
    <div class="seg v3seg">
      <button data-m="orbit" class="${mode === "orbit" ? "on" : ""}">Orbit</button>
      <button data-m="walk" class="${mode === "walk" ? "on" : ""}">Walk</button>
      <button data-m="top">Top</button>
      <button data-m="iso">Reset</button>
    </div>
    <div class="note v3keys">${mode === "walk" ? "Click the view, then W A S D to walk, mouse to look, Shift to run, Q / E down / up, Esc to stop." : "Drag to orbit · right-drag to pan · wheel to zoom"}</div>
    <h4>What's what</h4>
    <div class="v3types">${Object.entries(TYPES).filter(([t]) => counts[t]).map(([t, d]) =>
      `<span class="v3type"><i style="background:${d.color ? `var(--t-${t}, ${d.color})` : "var(--muted)"}"></i>${esc(d.label)} <b>${counts[t]}</b></span>`).join("")}</div>
    <button id="v3identify" class="btn wide">Fix on the plan…</button>
    <div class="note">Walls come from the filled (poche) walls and paired wall lines; doors from swings; windows from thin strips in walls. Anything it got wrong, fix on the plan.</div>
    <h4 class="v3h4">Heights <span class="seg v3seg v3units" role="radiogroup" aria-label="Units">${["ft", "cm"].map((u) =>
      `<button data-u="${u}" class="${p3.units === u ? "on" : ""}">${u}</button>`).join("")}</span></h4>
    <div class="v3heights">${HEIGHT_ROWS.map(([k, label]) => {
      const cm = p3.units === "cm", v = p3.heights[k];
      return `<label>${esc(label)}<span class="v3in"><input type="number" step="${cm ? 1 : 0.25}" min="0" max="${cm ? 6000 : 200}" data-h="${k}" value="${cm ? Math.round(v * CM) : +v.toFixed(2)}"><small>${p3.units}</small></span></label>`;
    }).join("")}</div>
    <div class="v3toggles">
      <label title="Colour each type like the legend above"><input type="checkbox" id="v3paint" ${p3.paint === false ? "" : "checked"}> Paint by type</label>
      <label><input type="checkbox" id="v3shadows" ${p3.shadows === false ? "" : "checked"}> Shadows</label>
      <label><input type="checkbox" id="v3lines" ${p3.lines === false ? "" : "checked"}> Floor lines</label>
      <label><input type="checkbox" id="v3edges" ${p3.edges === false ? "" : "checked"}> Edges</label>
    </div>
    <button id="v3png" class="btn wide">Save image</button>
    <div id="v3status" class="note">${esc(p3.status || "")}</div>`;
  $("v3close").onclick = close3D;
  $("v3view").onchange = (ev) => { p3.view = ev.target.value; rebuild3d(); };
  $("v3scale").onchange = (ev) => { p3.scale = ev.target.value; p3.auto.clear(); rebuild3d(); };
  document.querySelectorAll(".v3seg button").forEach((b) => (b.onclick = () => {
    const m = b.dataset.m;
    if (m === "top" || m === "iso") p3.viewer.resetView(m); else p3.viewer.setMode(m);
    renderPanel3d();
  }));
  $("v3identify").onclick = enterIdentify;
  document.querySelectorAll(".v3units button").forEach((b) => (b.onclick = () => {
    p3.units = b.dataset.u;
    try { localStorage.setItem("daniclean:units", p3.units); } catch { /* */ }
    renderPanel3d();
  }));
  document.querySelectorAll(".v3heights input").forEach((inp) => (inp.oninput = () => {
    const v = parseFloat(inp.value) / (p3.units === "cm" ? CM : 1);
    if (v >= 0) { p3.heights[inp.dataset.h] = v; try { localStorage.setItem("daniclean:heights", JSON.stringify(p3.heights)); } catch { /* */ } rebuildSoon(); }
  }));
  const tog = (id, key, opt) => ($(id).onchange = (ev) => { p3[key] = ev.target.checked; p3.viewer.set({ [opt]: ev.target.checked }); });
  tog("v3paint", "paint", "paint"); tog("v3shadows", "shadows", "shadows"); tog("v3lines", "lines", "floorLines"); tog("v3edges", "edges", "edges");
  $("v3png").onclick = () => {
    const a = document.createElement("a");
    a.href = p3.viewer.snapshot();
    a.download = `${(state.doc.name || "plan").replace(/\.pdf$/i, "")} - 3D.png`;
    a.click();
  };
}

function enterIdentify() {
  p3.identify = true;
  p3.open = false;
  mark3dButton();
  $("view3d").hidden = true;
  if (p3.viewer) p3.viewer.stop();
  $("clickmode").hidden = true;
  $("typebar").hidden = false;
  renderTypebar(); draw(); renderHover();
}
function exitIdentify(back3d = true) {
  if (!p3.identify) return;
  p3.identify = false;
  mark3dButton();
  $("typebar").hidden = true;
  draw(); renderHover();
  if (back3d) open3D(); else if (state.doc) $("clickmode").hidden = false;
}
function renderTypebar() {
  const here = els.filter((e) => e.view === p3.view && e.items.some((it) => !it.gone));
  const counts = {};
  for (const e of here) { const t = typeOf(e); counts[t] = (counts[t] || 0) + 1; }
  $("typebar").innerHTML = `<span class="seg-label">Click marks as</span>` + Object.entries(TYPES).map(([t, d]) =>
    `<button data-t="${t}" class="${t === p3.brush ? "on" : ""}" title="${esc(d.label)} (key ${d.key})"><i style="background:${d.color ? `var(--t-${t}, ${d.color})` : "var(--muted)"}"></i>${esc(d.label.split(" (")[0].split(" /")[0])}${counts[t] ? ` <small>${counts[t]}</small>` : ""}</button>`).join("")
    + `<button class="back" id="typeback">View in 3D ▸</button>`;
  $("typebar").querySelectorAll("button[data-t]").forEach((b) => (b.onclick = () => { p3.brush = b.dataset.t; renderTypebar(); }));
  $("typeback").onclick = () => exitIdentify(true);
}

// saved per file, like your other changes
function typesKey() { return state.doc ? `daniclean:types:${state.doc.name}:${state.doc.pages}` : null; }
function saveTypes() { const k = typesKey(); if (k) try { localStorage.setItem(k, JSON.stringify([...p3.types])); } catch { /* quota */ } projectSaveSoon(); }
function loadTypes() { const k = typesKey(); try { p3.types = new Map(JSON.parse(localStorage.getItem(k) || "[]")); } catch { p3.types = new Map(); } }

// hooks called from app.js
function plan3dPageChanged() {
  p3.auto.clear();
  const views = state.data ? drawingsForThreeD() : [];
  if (!views.some((v) => v.id === p3.view)) p3.view = views[0]?.id || null;
  if (p3.identify) renderTypebar();
  if (p3.open) { if (!views.length) close3D(); else rebuild3d(); }
}
function plan3dDocChanged() { loadTypes(); p3.auto.clear(); p3.view = null; if (p3.open) close3D(); exitIdentify(false); }
function plan3dEdited() { p3.auto.clear(); if (p3.identify) renderTypebar(); }
function plan3dTheme(dark) {
  const look = look3d(dark);
  if (p3.viewer) p3.viewer.theme(dark, look);
}

$("open3d").addEventListener("click", () => {
  if (p3.open || p3.identify) { exitIdentify(false); close3D(); } else open3D();
});
function mark3dButton() { const b = $("open3d"); const on = p3.open || !!p3.identify; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); b.title = on ? "Back to the plan" : "See this drawing in 3D and walk through it"; }
window.addEventListener("keydown", (ev) => {
  if (ev.target.matches("input, select, textarea")) return;
  if (ev.key === "Escape") { if (p3.identify) exitIdentify(true); else if (p3.open && (!p3.viewer || p3.viewer.mode !== "walk")) close3D(); }
  if (p3.identify) {
    const t = Object.entries(TYPES).find(([, d]) => d.key === ev.key);
    if (t) { p3.brush = t[0]; renderTypebar(); }
  }
});
