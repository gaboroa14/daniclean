"use strict";
// daniclean 3D: say what each element is (wall, door, window, furniture...), give the types a
// height, and walk through the result. Shares globals with app.js (state, els, draw, ...).

// one: what a single element is called in the 3D selection and the export ("Door 3");
// many: the name of the group that holds all of them
const TYPES = {
  wall: { label: "Wall", color: "#3b82f6", key: "1", one: "Wall", many: "Walls" },
  lowwall: { label: "Low wall / parapet", color: "#06b6d4", key: "2", one: "Low wall", many: "Low walls" },
  column: { label: "Column", color: "#6366f1", key: "3", one: "Column", many: "Columns" },
  window: { label: "Window", color: "#0ea5e9", key: "4", one: "Window", many: "Windows" },
  door: { label: "Door", color: "#f59e0b", key: "5", one: "Door", many: "Doors" },
  glass: { label: "Glass / storefront", color: "#14b8a6", key: "6", one: "Glass", many: "Glass" },
  counter: { label: "Counter", color: "#a855f7", key: "7", one: "Counter", many: "Counters" },
  furniture: { label: "Furniture", color: "#ec4899", key: "8", one: "Furniture", many: "Furniture" },
  tall: { label: "Tall cabinet / shelving", color: "#8b5cf6", key: "9", one: "Tall cabinet", many: "Tall cabinets" },
  floor: { label: "Floor lines (flat)", color: null, key: "0" },
  hidden: { label: "Leave out", color: "#94a3b8", key: "-" },
};
// Each design can recolour the types (--t-wall, ...) and the 3D scene (--v3-sky, ...); these are
// the default design's values, and what's used if a token is missing.
const TYPE_DEFAULTS = Object.fromEntries(Object.entries(TYPES).map(([t, d]) => [t, d.color]));
// colours you picked for a whole type in the 3D view, on top of the design's (kept in this browser)
const typeColors = (() => { try { return JSON.parse(localStorage.getItem("daniclean:typecolors") || "{}"); } catch { return {}; } })();
function saveTypeColors() { try { localStorage.setItem("daniclean:typecolors", JSON.stringify(typeColors)); } catch { /* quota */ } }
function syncTypeColors() {
  for (const [t, d] of Object.entries(TYPES)) if (TYPE_DEFAULTS[t]) d.color = typeColors[t] || cssColor(`--t-${t}`, TYPE_DEFAULTS[t]);
}
const swatchBg = (t) => (TYPES[t].color ? (typeColors[t] || `var(--t-${t}, ${TYPES[t].color})`) : "var(--muted)");
function look3d(dark) {
  syncTypeColors();
  return {
    sky: cssColor("--v3-sky", dark ? "#1a1e25" : "#e9edf2"),
    line: cssColor("--v3-line", dark ? "#9aa3ad" : "#6b6f76"),
    edge: cssColor("--v3-edge", dark ? "#0d0f12" : "#50545b"),
    pick: cssColor("--accent", dark ? "#8eb4ff" : "#2757cc"),
    colors: Object.fromEntries(Object.entries(TYPES).filter(([, d]) => d.color).map(([t, d]) => [t, d.color])),
    exact: Object.keys(typeColors),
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
  elHeights: new Map(), // element id -> {top, sill, head} in feet: that one piece's own heights
  elColors: new Map(),  // element id -> "#rrggbb": that one piece's own colour
  sel: new Set(),       // elements picked in the 3D view
  desc: null,           // the scene last shown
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
    const t = typeOf(e), el = e.id;
    counts[t] = (counts[t] || 0) + 1;
    if (t === "hidden") continue;
    const items = e.items.filter((it) => !it.gone);
    const own = p3.elHeights.get(el) || {}, top = own.top ?? typeHeight(t);
    if (t === "wall" || t === "lowwall" || t === "column") {
      const mat = t;
      const fills = items.filter(solidFill);
      if (fills.length) for (const it of fills) prisms.push({ rings: ringsOf(it), base: 0, top, mat, el });
      else for (const s of segsOf(items)) wallSegs.push({ a: P(s[0], s[1]), b: P(s[2], s[3]), top, mat, el });
    } else if (t === "window") {
      const ob = orientedBox(segsOf(items).map((s) => [P(s[0], s[1]), P(s[2], s[3])]).flat());
      if (!ob) continue;
      const T = Math.max(ob.T, 0.3), ring = (sOff) => rect(ob, T, sOff);
      const sill = own.sill ?? H.sill, head = Math.max(own.head ?? H.head, sill);
      if (sill > 0) prisms.push({ rings: [ring(0)], base: 0, top: sill, mat: "wall", el });
      panels.push({ a: ob.mid0, b: ob.mid1, base: sill, top: head, thick: 0.08, mat: "window", el });
      if (top > head) prisms.push({ rings: [ring(0)], base: head, top, mat: "wall", el });
      // frame lines at sill height read like a window from above
      if (sill > 0.15) prisms.push({ rings: [rect(ob, T, 0)], base: sill - 0.15, top: sill, mat: "counter", el });
    } else if (t === "door") {
      flat(items);  // the swing stays on the floor
      for (const it of items) if (!it.c) for (const s of segsOf([it])) {
        if (Math.hypot(s[2] - s[0], s[3] - s[1]) * k >= 1.2) panels.push({ a: P(s[0], s[1]), b: P(s[2], s[3]), base: 0, top, thick: 0.15, mat: "door", el });
      }
    } else if (t === "glass") {
      for (const s of segsOf(items)) if (Math.hypot(s[2] - s[0], s[3] - s[1]) * k >= 0.4) panels.push({ a: P(s[0], s[1]), b: P(s[2], s[3]), base: 0, top, thick: 0.08, mat: "glass", el });
    } else if (t === "counter" || t === "furniture" || t === "tall") {
      let solid = false;
      for (const it of items) {
        const rings = it.d.filter((d) => (it.f || closed(d)) && polyArea(d) * k * k >= 0.3)
          .map((d) => { const r = []; for (let q = 0; q < d.length; q += 2) r.push(P(d[q], d[q + 1])); return r; });
        if (rings.length) { prisms.push({ rings, base: 0, top, mat: t, el }); solid = true; }
      }
      if (!solid) {  // open outlines: a box over the element's footprint
        const ob = orientedBox(segsOf(items).map((s) => [P(s[0], s[1]), P(s[2], s[3])]).flat());
        if (ob && ob.L > 0.3) prisms.push({ rings: [rect(ob, Math.max(ob.T, 0.3), 0)], base: 0, top, mat: t, el });
      }
    } else flat(items);
  }
  pairWalls(wallSegs, prisms, panels);
  // every element that ended up in the model gets a name: "Door 1", "Door 2", ... in plan order
  const names = {}, seq = {}, built = new Set([...prisms, ...panels].map((p) => p.el));
  for (const e of list) {
    if (names[e.id] || !built.has(e.id)) continue;
    const t = typeOf(e);
    seq[t] = (seq[t] || 0) + 1;
    names[e.id] = { type: t, name: `${TYPES[t].one || TYPES[t].label} ${seq[t]}` };
  }
  for (const p of [...prisms, ...panels]) if (p3.elColors.has(p.el)) p.color = p3.elColors.get(p.el);
  const pts = [];
  for (const p of prisms) for (const r of p.rings) for (const q of r) pts.push(q);
  for (let i = 0; i < lines.length; i += 2) pts.push([lines[i], lines[i + 1]]);
  for (const p of panels) {  // the slab's corners, not just its centre line
    const dx = p.b[0] - p.a[0], dz = p.b[1] - p.a[1], l = Math.hypot(dx, dz) || 1, nx = -dz / l * p.thick / 2, nz = dx / l * p.thick / 2;
    for (const q of [p.a, p.b]) pts.push([q[0] + nx, q[1] + nz], [q[0] - nx, q[1] - nz]);
  }
  const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1]);
  const bounds = pts.length ? [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)] : [-10, -10, 10, 10];
  return { prisms, panels, lines, bounds, eye: H.person * EYE_RATIO, counts, k, names };
}

// the height a type gets from the Heights panel (a window's is the wall above it)
function typeHeight(t) {
  const H = p3.heights;
  if (t === "lowwall") return H.lowwall;
  if (t === "door" || t === "glass" || t === "counter" || t === "furniture" || t === "tall") return H[t];
  return H.wall;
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
    prisms.push({ rings: [[at(best.lo, 0), at(best.hi, 0), at(best.hi, best.d), at(best.lo, best.d)]], base: 0, top: A.top, mat: A.mat, el: A.el });
  }
  S.forEach((s, i) => { if (!paired.has(i) && s.len >= 0.6) panels.push({ a: s.a, b: s.b, base: 0, top: s.top, thick: 0.3, mat: s.mat, el: s.el }); });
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
        colors: { ...look.colors }, onPick: pick3d, onLock: renderHud, onGame: gameChanged, onStatus: (t) => { p3.status = t; const el = $("v3status"); if (el) el.textContent = t; } });
    }
    p3.viewer.start();
    rebuild3d();
  } catch (err) { toast("3D isn't available here: " + err.message, true); close3D(); }
  finally { busy(false); }
}
function close3D() {
  p3.open = false;
  setSel([]);
  renderHud();
  mark3dButton();
  $("view3d").hidden = true;
  if (state.doc && !p3.identify) $("clickmode").hidden = false;
  if (p3.viewer) p3.viewer.stop();
}
function rebuild3d({ quiet = false } = {}) {
  if (!p3.viewer || !p3.open) return;
  const desc = buildScene(p3.view);
  p3.lastCounts = desc.counts;
  p3.desc = desc;
  // same drawing at the same scale: an edit, so the camera (and a walk) stays where it is
  const keep = p3.shown === `${p3.view}|${p3.scale}`;
  p3.viewer.show(desc, { keep });
  p3.shown = `${p3.view}|${p3.scale}`;
  // quiet: a colour picker is open in the selection card, so don't redraw it
  setSel([...p3.sel].filter((id) => desc.names[id]), { quiet });  // keep what's still there selected
  if (!quiet) renderPanel3d();
}
let rebuildTimer = 0;
function rebuildSoon(ms = 250, opts) { clearTimeout(rebuildTimer); rebuildTimer = setTimeout(() => rebuild3d(opts), ms); }

function renderPanel3d() {
  const views = drawingsForThreeD();
  const view = state.data.views.find((v) => v.id === p3.view);
  const counts = p3.lastCounts || {};
  const scaleOpts = ["auto", ...state.config.scales.filter((s) => s !== "auto" && s !== "paper")];
  const mode = p3.viewer ? p3.viewer.mode : "orbit";
  const fold = (k) => (typeof foldClass === "function" ? foldClass(k) : "");
  const info = (t) => `<span class="info" data-tip="${esc(t)}">i</span>`;
  // pieces that keep their own height for this row, so the row's value doesn't move them
  const ownFor = (k) => ownHeights().filter((id) => {
    const o = p3.elHeights.get(id), t = p3.desc && p3.desc.names[id] && p3.desc.names[id].type;
    if (!t) return false;
    if (k === "sill" || k === "head") return o[k] != null;
    return o.top != null && (k === "wall" ? t === "wall" || t === "column" || t === "window" : t === k);
  }).length;
  $("v3panel").innerHTML = `
    <div class="v3head"><b>3D view</b><button id="v3close" class="x" title="Back to the plan (Esc)" aria-label="Back to the plan">✕</button></div>
    <section class="v3sec${fold("v3-view")}" data-sec="v3-view">
      <h4 class="fold">View ${info("Orbit: drag to turn, right-drag to pan, scroll to zoom, click a piece to select it (Shift+click adds). Walk: click the view, then WASD to move, mouse to look, Shift to run, Q/E down/up; click what the crosshair is on to select it. Esc frees the mouse.")}</h4>
      <label class="stack">Drawing
        <select id="v3view">${views.map((v) => `<option value="${esc(v.id)}" ${v.id === p3.view ? "selected" : ""}>${esc(viewName(v.id))}</option>`).join("")}</select></label>
      <label class="stack">Scale
        <select id="v3scale">${scaleOpts.map((s) => `<option value="${esc(s)}" ${s === p3.scale ? "selected" : ""}>${s === "auto" ? "Auto" : esc(s)}</option>`).join("")}</select></label>
      ${p3.scale === "auto" ? `<div class="note">${esc(scaleText(view))}</div>` : ""}
      <div class="seg v3seg v3modes">
        <button data-m="orbit" class="${mode === "orbit" ? "on" : ""}">Orbit</button>
        <button data-m="walk" class="${mode === "walk" ? "on" : ""}">Walk</button>
        <button data-m="top">Top</button>
        <button data-m="iso">Reset</button>
      </div>
    </section>
    <section class="v3sec${fold("v3-types")}" data-sec="v3-types">
      <h4 class="fold">Types ${info("Walls come from filled walls and paired lines, doors from swings, windows from thin strips in walls. Click a colour square to recolour every piece of that type.")}</h4>
      <div class="v3types">${Object.entries(TYPES).filter(([t]) => counts[t]).map(([t, d]) =>
        `<span class="v3type">${d.color ? `<label class="v3swatch" title="Colour of every ${esc((d.one || d.label).toLowerCase())}"><input type="color" data-tc="${t}" value="${d.color}"><i style="background:${swatchBg(t)}"></i></label>` : `<i style="background:var(--muted)"></i>`}${esc(d.label)} <b>${counts[t]}</b></span>`).join("")}</div>
      ${Object.keys(typeColors).length ? `<a href="#" id="v3creset" class="v3link">Reset colours</a>` : ""}
      <button id="v3identify" class="btn wide">Fix on plan</button>${leftOut().length ? `
      <button id="v3unhide" class="btn wide">Restore omitted (${leftOut().length})</button>` : ""}
    </section>
    <section class="v3sec${fold("v3-heights")}" data-sec="v3-heights">
      <h4 class="fold v3h4"><span>Heights ${info("The height of every piece of a type. A piece you gave its own height (select it in the view) keeps it: changing the type's value here doesn't move it. “own” counts those pieces.")}</span><span class="seg v3seg v3units" role="radiogroup" aria-label="Units">${["ft", "cm"].map((u) =>
        `<button data-u="${u}" class="${p3.units === u ? "on" : ""}">${u}</button>`).join("")}</span></h4>
      <div class="v3heights">${HEIGHT_ROWS.map(([k, label]) => {
        const cm = p3.units === "cm", v = p3.heights[k], n = k === "person" ? 0 : ownFor(k);
        return `<label>${esc(label)}${n ? ` <small class="own" data-tip="${n === 1 ? "1 piece keeps" : n + " pieces keep"} its own height; this value doesn't change ${n === 1 ? "it" : "them"}">${n} own</small>` : ""}<span class="v3in"><input type="number" step="${cm ? 1 : 0.25}" min="0" max="${cm ? 6000 : 200}" data-h="${k}" value="${cm ? Math.round(v * CM) : +v.toFixed(2)}"><small>${p3.units}</small></span></label>`;
      }).join("")}</div>
      ${ownHeights().length ? `<a href="#" id="v3hreset" class="v3link" title="Every piece goes back to its type's height">Reset own heights (${ownHeights().length})</a>` : ""}
    </section>
    <section class="v3sec${fold("v3-display")}" data-sec="v3-display">
      <h4 class="fold">Display</h4>
      <div class="v3toggles">
        <label title="Colour each type like the swatches above"><input type="checkbox" id="v3paint" ${p3.paint === false ? "" : "checked"}> Paint by type</label>
        <label><input type="checkbox" id="v3shadows" ${p3.shadows === false ? "" : "checked"}> Shadows</label>
        <label><input type="checkbox" id="v3lines" ${p3.lines === false ? "" : "checked"}> Floor lines</label>
        <label><input type="checkbox" id="v3edges" ${p3.edges === false ? "" : "checked"}> Edges</label>
      </div>
      <button id="v3png" class="btn wide">Save image</button>
      <div id="v3status" class="note">${esc(p3.status || "")}</div>
    </section>`;
  $("v3close").onclick = close3D;
  $("v3view").onchange = (ev) => { p3.view = ev.target.value; p3.sel.clear(); rebuild3d(); };
  $("v3scale").onchange = (ev) => { p3.scale = ev.target.value; p3.auto.clear(); rebuild3d(); };
  document.querySelectorAll(".v3modes button").forEach((b) => (b.onclick = () => {
    const m = b.dataset.m;
    if (m === "top" || m === "iso") p3.viewer.resetView(m); else p3.viewer.setMode(m);
    renderPanel3d(); renderHud();
  }));
  // a type's colour: live while the picker is open, without redrawing the panel under it
  document.querySelectorAll(".v3types input[data-tc]").forEach((inp) => {
    inp.oninput = () => {
      typeColors[inp.dataset.tc] = inp.value;
      inp.nextElementSibling.style.background = inp.value;
      if (p3.paint === false) { p3.paint = true; p3.viewer.set({ paint: true }); $("v3paint").checked = true; }
      p3.viewer.theme(palette.dark, look3d(palette.dark));
    };
    inp.onchange = () => { saveTypeColors(); renderPanel3d(); renderPick(); if (p3.identify) draw(); };
  });
  if ($("v3creset")) $("v3creset").onclick = (ev) => {
    ev.preventDefault();
    for (const t of Object.keys(typeColors)) delete typeColors[t];
    saveTypeColors(); plan3dTheme(palette.dark); renderPick();
  };
  $("v3identify").onclick = enterIdentify;
  if ($("v3unhide")) $("v3unhide").onclick = () => { for (const id of leftOut()) p3.types.delete(id); saveTypes(); rebuild3d(); };
  if ($("v3hreset")) $("v3hreset").onclick = (ev) => { ev.preventDefault(); for (const id of ownHeights()) p3.elHeights.delete(id); saveTypes(); rebuild3d(); };
  document.querySelectorAll(".v3panel .v3units button").forEach((b) => (b.onclick = () => setUnits(b.dataset.u)));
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

// ---------- picking pieces in 3D ----------
const elOf = (id) => { const i = elById.get(id); return i === undefined ? undefined : els[i]; };
function leftOut() {  // elements of this drawing you marked "Leave out"
  return [...p3.types].filter(([id, t]) => t === "hidden" && elOf(id)?.view === p3.view).map(([id]) => id);
}
function setUnits(u) {  // the panel and the selection card share one unit
  p3.units = u;
  try { localStorage.setItem("daniclean:units", p3.units); } catch { /* */ }
  renderPanel3d(); renderPick();
}
function ownHeights() { return [...p3.elHeights.keys()].filter((id) => elOf(id)?.view === p3.view); }
function pick3d(id, add) {
  if (!add) setSel(id ? [id] : []);
  else if (id) { const s = new Set(p3.sel); if (s.has(id)) s.delete(id); else s.add(id); setSel([...s]); }
}
function setSel(ids, { quiet = false } = {}) {
  p3.sel = new Set(ids);
  if (p3.viewer) p3.viewer.select(ids);
  if (!quiet) renderPick();
  renderHud();
}
function fmtLen(ft) {
  if (p3.units === "cm") return ft * CM >= 1000 ? `${(ft * CM / 100).toFixed(2)} m` : `${Math.round(ft * CM)} cm`;
  let inch = Math.round(ft * 12);
  return `${Math.floor(inch / 12)}'-${inch % 12}"`;
}
// size of the selected pieces: length and thickness along their own long side (so a diagonal
// wall reads right), and height
function sizeOf(ids) {
  const set = new Set(ids), pts = [], edges = [];
  let lo = Infinity, hi = -Infinity;
  for (const p of p3.desc.prisms) if (set.has(p.el)) {
    lo = Math.min(lo, p.base); hi = Math.max(hi, p.top);
    for (const r of p.rings) r.forEach((q, i) => { pts.push(q); edges.push([q, r[(i + 1) % r.length]]); });
  }
  for (const p of p3.desc.panels) if (set.has(p.el)) {
    lo = Math.min(lo, p.base); hi = Math.max(hi, p.top);
    const dx = p.b[0] - p.a[0], dz = p.b[1] - p.a[1], l = Math.hypot(dx, dz) || 1, h = p.thick / 2;
    const n = [-dz / l * h, dx / l * h];
    pts.push([p.a[0] + n[0], p.a[1] + n[1]], [p.b[0] + n[0], p.b[1] + n[1]], [p.a[0] - n[0], p.a[1] - n[1]], [p.b[0] - n[0], p.b[1] - n[1]]);
    edges.push([p.a, p.b]);
  }
  if (!pts.length) return null;
  const long = edges.reduce((a, e) => { const l = Math.hypot(e[1][0] - e[0][0], e[1][1] - e[0][1]); return l > a.l ? { e, l } : a; }, { l: 0 });
  const th = long.e ? Math.atan2(long.e[1][1] - long.e[0][1], long.e[1][0] - long.e[0][0]) : 0;
  const u = [Math.cos(th), Math.sin(th)];
  let t0 = Infinity, t1 = -Infinity, s0 = Infinity, s1 = -Infinity;
  for (const [x, z] of pts) {
    const t = x * u[0] + z * u[1], q = -x * u[1] + z * u[0];
    t0 = Math.min(t0, t); t1 = Math.max(t1, t); s0 = Math.min(s0, q); s1 = Math.max(s1, q);
  }
  return { L: t1 - t0, T: s1 - s0, H: hi - lo };
}
function renderPick() {
  const box = $("v3pick");
  if (!box) return;
  const ids = [...p3.sel].filter((id) => p3.desc && p3.desc.names[id]);
  if (!ids.length || !p3.open) { box.hidden = true; box.innerHTML = ""; return; }
  const names = p3.desc.names, types = ids.map((id) => names[id].type);
  const one = ids.length === 1, same = types.every((t) => t === types[0]);
  const swatch = (t) => `<i style="background:${swatchBg(t)}"></i>`;
  let title;
  if (one) title = `${p3.elColors.has(ids[0]) ? `<i style="background:${p3.elColors.get(ids[0])}"></i>` : swatch(types[0])}${esc(names[ids[0]].name)}`;
  else {
    const by = {};
    for (const t of types) by[t] = (by[t] || 0) + 1;
    title = `${ids.length} selected${same ? "" : ` <small>${Object.entries(by).map(([t, n]) => `${swatch(t)}${n} ${esc(n === 1 ? TYPES[t].one : TYPES[t].many)}`).join(" · ")}</small>`}`;
  }
  const sz = sizeOf(ids);
  const size = sz ? `${fmtLen(sz.L)} long × ${fmtLen(sz.T)} thick × ${fmtLen(sz.H)} high` : "";
  const mine = ids.some((id) => p3.types.has(id));
  // this piece's own heights; a blank box means the selected pieces differ
  const cm = p3.units === "cm", show = (v) => (cm ? Math.round(v * CM) : +v.toFixed(2));
  const common = (f) => { const v = ids.map(f); return v.every((x) => Math.abs(x - v[0]) < 1e-6) ? show(v[0]) : ""; };
  const own = (id) => p3.elHeights.get(id) || {};
  const windows = ids.filter((id) => names[id].type === "window");
  const hRow = (key, label, val, tip) => `<label title="${esc(tip)}">${label} <span class="v3in"><input type="number" step="${cm ? 1 : 0.25}" min="0" max="${cm ? 6000 : 200}"
    data-eh="${key}" value="${val}" placeholder="mixed"></span></label>`;
  const heights = hRow("top", windows.length === ids.length ? "Wall to" : "Height",
    common((id) => own(id).top ?? typeHeight(names[id].type)), "Height of the selected pieces (for a window, the top of the wall above it)")
    + (windows.length ? hRow("sill", "Sill", common((id) => own(id).sill ?? p3.heights.sill), "Window sill height")
      + hRow("head", "Head", common((id) => own(id).head ?? p3.heights.head), "Window head height") : "");
  const custom = ids.some((id) => p3.elHeights.has(id));
  // the type's own height, to show what "Type height" goes back to
  const typeTops = [...new Set(types.map((t) => typeHeight(t)))];
  const typeLabel = typeTops.length === 1 ? `Type height (${fmtLen(typeTops[0])})` : "Type heights";
  // colour: the piece's own, else its type's
  const colorOf = (id) => p3.elColors.get(id) || TYPES[names[id].type].color || "#cccccc";
  const ownColor = ids.some((id) => p3.elColors.has(id));
  box.innerHTML = `
    <div class="v3pick-top"><b>${title}</b><button id="v3pickx" class="x" title="Clear the selection (Esc)" aria-label="Clear the selection">✕</button></div>
    ${size ? `<div class="note">${size}</div>` : ""}
    <div class="v3pick-row">
      <label>Type <select id="v3pickas">
        ${same ? "" : `<option value="" selected>Mixed</option>`}
        ${Object.entries(TYPES).map(([t, d]) => `<option value="${t}" ${same && t === types[0] ? "selected" : ""}>${esc(d.label)}</option>`).join("")}
        ${mine ? `<option value="auto">Auto</option>` : ""}
      </select></label>
    </div>
    <div class="v3pick-row v3pick-h">${heights}<span class="seg v3units" role="radiogroup" aria-label="Units">${["ft", "cm"].map((u) =>
      `<button data-u="${u}" class="${p3.units === u ? "on" : ""}">${u}</button>`).join("")}</span>${custom ? `<button id="v3pickreset" class="btn small" title="Drop this piece's own height and follow its type's again">${typeLabel}</button>` : ""}</div>
    <div class="v3pick-row">
      <label title="This piece's own colour (in the view and the SketchUp export)">Colour <input type="color" id="v3pickcolor" value="${colorOf(ids[0])}"></label>
      ${ownColor ? `<button id="v3pickcreset" class="btn small" title="Use the type's colour again">Type colour</button>` : ""}
    </div>
    <div class="v3pick-row">
      <button id="v3pickplan" class="btn small">Show on plan</button>
      <button id="v3pickhide" class="btn small" title="Leave out of the 3D view and the export (Delete)">Leave out</button>
    </div>`;
  box.hidden = false;
  $("v3pickx").onclick = () => setSel([]);
  box.querySelectorAll(".v3units button").forEach((b) => (b.onclick = () => setUnits(b.dataset.u)));
  $("v3pickas").onchange = (ev) => { if (ev.target.value) markSel(ev.target.value); };
  $("v3pickhide").onclick = () => markSel("hidden");
  box.querySelectorAll("input[data-eh]").forEach((inp) => (inp.onchange = () => {
    const v = parseFloat(inp.value) / (cm ? CM : 1);
    if (!(v >= 0)) return;
    for (const id of ids) {
      if (inp.dataset.eh !== "top" && names[id].type !== "window") continue;  // sill / head are windows only
      p3.elHeights.set(id, { ...own(id), [inp.dataset.eh]: v });
    }
    saveTypes(); rebuild3d();
  }));
  if ($("v3pickreset")) $("v3pickreset").onclick = () => { for (const id of ids) p3.elHeights.delete(id); saveTypes(); rebuild3d(); };
  // live while the picker is open (quiet: the card, and the picker in it, stay put)
  $("v3pickcolor").oninput = (ev) => { for (const id of ids) p3.elColors.set(id, ev.target.value); rebuildSoon(60, { quiet: true }); };
  $("v3pickcolor").onchange = () => { saveTypes(); rebuild3d(); };
  if ($("v3pickcreset")) $("v3pickcreset").onclick = () => { for (const id of ids) p3.elColors.delete(id); saveTypes(); rebuild3d(); };
  $("v3pickplan").onclick = () => {
    const bs = ids.map((id) => elOf(id)?.bbox).filter(Boolean);
    enterIdentify();
    if (bs.length) {
      const b = [Math.min(...bs.map((x) => x[0])), Math.min(...bs.map((x) => x[1])), Math.max(...bs.map((x) => x[2])), Math.max(...bs.map((x) => x[3]))];
      const m = Math.max(40, 0.6 * Math.max(b[2] - b[0], b[3] - b[1]));
      zoomTo([b[0] - m, b[1] - m, b[2] + m, b[3] + m]);
    }
  };
}
// re-type the selected pieces from the 3D view, like marking them on the plan
function markSel(type) {
  const ids = [...p3.sel];
  if (!ids.length) return;
  for (const id of ids) {
    const auto = p3.auto.get(id);
    if (type === "auto" || type === auto) p3.types.delete(id); else p3.types.set(id, type);
  }
  saveTypes();
  rebuild3d();
  const gone = ids.filter((id) => !p3.desc.names[id]).length;
  if (gone) toast(type === "hidden" ? `Left out ${gone === 1 ? "1 piece" : gone + " pieces"} · “Restore omitted” undoes it`
    : `${gone === 1 ? "1 piece is" : gone + " pieces are"} flat now (no 3D shape)`, false, 3500);
}

// ---------- walking: a crosshair, and editing what it's on ----------
// While walking with the mouse captured, a click picks what the crosshair is on; then the wheel
// raises or lowers it, 1–9 / 0 / − re-type it, Delete leaves it out. Esc frees the mouse for the card.
function selIds() { return [...p3.sel].filter((id) => p3.desc && p3.desc.names[id]); }
// the hotkey bar (app.js) shows what applies right now: plan, marking types, 3D orbit or walk
function helpContext() {
  if (p3.identify) return "identify";
  if (!p3.open) return "plan";
  return p3.viewer && p3.viewer.mode === "walk" ? "walk" : "orbit";
}
function helpChanged() { if (typeof renderHelp === "function") renderHelp(helpContext(), p3.sel.size > 0); }
// the zombie game (type "zombie" while walking) draws its own crosshair and HUD
function gameChanged(on) {
  p3.game = on;
  setTimeout(() => { renderHud(); if (!on && p3.open) renderPanel3d(); });
}
function renderHud() {
  helpChanged();
  const cross = $("v3cross"), hud = $("v3hud");
  if (!cross || !hud) return;
  if (p3.game) { cross.hidden = true; hud.hidden = true; return; }
  const walking = p3.open && p3.viewer && p3.viewer.mode === "walk", locked = walking && p3.viewer.locked;
  cross.hidden = !locked;
  if (!walking) { hud.hidden = true; return; }
  const ids = selIds(), k = (x) => `<kbd>${x}</kbd>`;
  let html;
  if (!locked && ids.length) {
    const names = p3.desc.names;
    html = `<b>${ids.length === 1 ? esc(names[ids[0]].name) : ids.length + " selected"}</b> · edit it in the card
      <span class="v3hud-keys">${k("Click")} the view to keep walking</span>`;
  } else if (!locked) html = `${k("Click")} the view to walk`;
  else if (!ids.length) html = `Aim and ${k("Click")} a piece · ${k("Esc")} frees the mouse`;
  else {
    const names = p3.desc.names, tops = ids.map((id) => (p3.elHeights.get(id) || {}).top ?? typeHeight(names[id].type));
    const same = tops.every((t) => Math.abs(t - tops[0]) < 1e-6);
    html = `<b>${ids.length === 1 ? esc(names[ids[0]].name) : ids.length + " selected"}</b> · ${same ? fmtLen(tops[0]) : "mixed"} high
      <span class="v3hud-keys">${k("Scroll")} height · ${k("1")}–${k("9")} type · ${k("Del")} leave out · ${k("Esc")} mouse</span>`;
  }
  hud.innerHTML = html;
  hud.hidden = false;
}
// raise or lower the selected pieces (each from its own current height)
function nudgeHeight(step) {
  const ids = selIds();
  if (!ids.length) return;
  for (const id of ids) {
    const own = p3.elHeights.get(id) || {}, top = own.top ?? typeHeight(p3.desc.names[id].type);
    p3.elHeights.set(id, { ...own, top: Math.max(0.1, Math.round((top + step) * 1000) / 1000) });
  }
  renderHud();
  clearTimeout(nudgeHeight.save);
  nudgeHeight.save = setTimeout(saveTypes, 400);
  rebuildSoon(120);
}
let wheelAcc = 0;
$("v3canvas").addEventListener("wheel", (ev) => {
  if (!p3.open || !p3.viewer || p3.viewer.mode !== "walk" || !selIds().length) return;
  ev.preventDefault();
  wheelAcc += ev.deltaY;
  if (Math.abs(wheelAcc) < 40) return;  // trackpads send many small steps
  const step = (p3.units === "cm" ? 5 / CM : 0.25) * (ev.shiftKey ? 4 : 1);
  nudgeHeight(wheelAcc < 0 ? step : -step);
  wheelAcc = 0;
}, { passive: false });

// the Download menu's SketchUp option: pick which drawing's 3D model to export
function fillDaeViews() {
  const sel = $("daeview"), views = state.data ? drawingsForThreeD() : [];
  const pick = views.some((v) => v.id === sel.value) ? sel.value : (views.some((v) => v.id === p3.view) ? p3.view : views[0]?.id);
  sel.innerHTML = views.map((v) => `<option value="${esc(v.id)}" ${v.id === pick ? "selected" : ""}>${esc(viewName(v.id))}</option>`).join("");
  sel.disabled = views.length < 2;
  $("dlgo").disabled = !views.length;
}
async function exportDae(vid = p3.view) {
  const views = state.data ? drawingsForThreeD() : [];
  if (!views.some((v) => v.id === vid)) vid = views[0]?.id;
  if (!vid) { toast("Nothing on this page to build in 3D"); return; }
  busy(true, "Exporting…");
  try {
    const [{ toCollada }, { materialsFor }] = await Promise.all([import("/static/collada.js"), p3.loading = p3.loading || import("/static/viewer3d.js")]);
    const desc = buildScene(vid);  // fresh: the 3D view needn't be open
    const view = viewName(vid), doc = (state.doc.name || "plan").replace(/\.pdf$/i, "");
    // "Colours" off: leave out the colours picked here (per type and per piece), keep the rest
    const mine = $("daecolors").checked, look = look3d(palette.dark);
    if (!mine) {
      for (const t of look.exact) look.colors[t] = cssColor(`--t-${t}`, TYPE_DEFAULTS[t]);
      for (const p of [...desc.prisms, ...desc.panels]) delete p.color;
    }
    const materials = materialsFor(look.colors, p3.paint !== false, mine ? look.exact : []);
    for (const [mat, m] of Object.entries(materials)) m.name = mat === "window" ? "Window glass" : (TYPES[mat]?.one || mat);
    const text = toCollada(desc, {
      names: desc.names,
      groups: Object.entries(TYPES).filter(([, d]) => d.many).map(([t, d]) => [t, d.many]),
      materials, title: `${doc} - ${view}`, lines: p3.lines !== false,
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "model/vnd.collada+xml" }));
    a.download = `${doc} - ${view}.dae`.replace(/[\\/:*?"<>|]+/g, "-");
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    const n = Object.keys(desc.names).length;
    toast(`Exported ${n} piece${n === 1 ? "" : "s"}, each its own group`, false, 3000);
  } catch (err) { toast("Couldn't export: " + err.message, true); }
  finally { busy(false); }
}

function enterIdentify() {
  p3.identify = true;
  setTimeout(helpChanged);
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
  setTimeout(helpChanged);
  mark3dButton();
  $("typebar").hidden = true;
  draw(); renderHover();
  if (back3d) open3D(); else if (state.doc) $("clickmode").hidden = false;
}
function renderTypebar() {
  const here = els.filter((e) => e.view === p3.view && e.items.some((it) => !it.gone));
  const counts = {};
  for (const e of here) { const t = typeOf(e); counts[t] = (counts[t] || 0) + 1; }
  $("typebar").innerHTML = `<span class="seg-label">Mark as</span>` + Object.entries(TYPES).map(([t, d]) =>
    `<button data-t="${t}" class="${t === p3.brush ? "on" : ""}" title="${esc(d.label)} (${d.key}) · ${counts[t] || 0} pieces. Click or Shift+drag to mark."><i style="background:${d.color ? `var(--t-${t}, ${d.color})` : "var(--muted)"}"></i>${esc(d.label.split(" (")[0].split(" /")[0])}</button>`).join("")
    + `<button class="back" id="typeback">Back to 3D</button>`;
  $("typebar").querySelectorAll("button[data-t]").forEach((b) => (b.onclick = () => { p3.brush = b.dataset.t; renderTypebar(); }));
  $("typeback").onclick = () => exitIdentify(true);
}

// saved per file, like your other changes
function typesKey() { return state.doc ? `daniclean:types:${state.doc.name}:${state.doc.pages}` : null; }
function saveTypes() {
  const k = typesKey();
  if (k) try {
    localStorage.setItem(k, JSON.stringify([...p3.types]));
    localStorage.setItem(k.replace(":types:", ":elh:"), JSON.stringify([...p3.elHeights]));
    localStorage.setItem(k.replace(":types:", ":elc:"), JSON.stringify([...p3.elColors]));
  } catch { /* quota */ }
  projectSaveSoon();
}
function loadTypes() {
  const k = typesKey();
  try { p3.types = new Map(JSON.parse(localStorage.getItem(k) || "[]")); } catch { p3.types = new Map(); }
  try { p3.elHeights = new Map(JSON.parse(k && localStorage.getItem(k.replace(":types:", ":elh:")) || "[]")); } catch { p3.elHeights = new Map(); }
  try { p3.elColors = new Map(JSON.parse(k && localStorage.getItem(k.replace(":types:", ":elc:")) || "[]")); } catch { p3.elColors = new Map(); }
}

// hooks called from app.js
function plan3dPageChanged() {
  p3.auto.clear();
  p3.shown = null;
  const views = state.data ? drawingsForThreeD() : [];
  if (!views.some((v) => v.id === p3.view)) p3.view = views[0]?.id || null;
  if (p3.identify) renderTypebar();
  if (p3.open) { if (!views.length) close3D(); else rebuild3d(); }
}
function plan3dDocChanged() { loadTypes(); p3.auto.clear(); p3.view = null; p3.shown = null; if (p3.open) close3D(); exitIdentify(false); }
function plan3dEdited() { p3.auto.clear(); if (p3.identify) renderTypebar(); }
function plan3dTheme(dark) {
  const look = look3d(dark);
  if (p3.viewer) p3.viewer.theme(dark, look);
  if (p3.open) renderPanel3d();
}

$("open3d").addEventListener("click", () => {
  if (p3.open || p3.identify) { exitIdentify(false); close3D(); } else open3D();
});
function mark3dButton() { const b = $("open3d"); const on = p3.open || !!p3.identify; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); b.title = on ? "Back to the plan" : "See this drawing in 3D and walk through it"; }
window.addEventListener("keydown", (ev) => {
  if (ev.target.matches("input, select, textarea")) return;
  if (ev.key === "Escape") {
    if (p3.identify) exitIdentify(true);
    else if (p3.open && p3.sel.size) setSel([]);
    else if (p3.open && (!p3.viewer || p3.viewer.mode !== "walk")) close3D();
  }
  if (p3.open && p3.sel.size && (ev.key === "Delete" || ev.key === "Backspace")) { ev.preventDefault(); markSel("hidden"); }
  // the type keys re-type what's selected in 3D (handy while walking)
  if (p3.open && !p3.identify && p3.sel.size && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    const t = Object.entries(TYPES).find(([, d]) => d.key === ev.key);
    if (t) { ev.preventDefault(); markSel(t[0]); }
  }
  if (p3.identify) {
    const t = Object.entries(TYPES).find(([, d]) => d.key === ev.key);
    if (t) { p3.brush = t[0]; renderTypebar(); }
  }
});
