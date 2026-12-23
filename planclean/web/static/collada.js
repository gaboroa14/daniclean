// daniclean 3D export: the model as a COLLADA (.dae) file, which SketchUp (File > Import), Blender,
// 3ds Max, Rhino and most other 3D tools open. Nothing is merged: every plan element is its own
// node (a group once imported), named like "Door 3", and sits in one node per type ("Doors",
// "Walls", ...), so clicking a wall picks that wall and not the whole building; open the group
// to edit its faces, or hide / delete it (or a whole type) in the Outliner.
// Each element node also carries its type in COLLADA's layer attribute, for importers that turn it into a tag / layer.
// Faces are written whole (a wall side is one rectangle, a top is one outline), not as triangles,
// so an imported wall is a few clean faces rather than a heap of slivers.
//
// desc: the scene the viewer shows (feet; x right, y up, z = plan down), with each prism and
// panel tagged with its element id (el). Output is in metres, Z up, plan north = +Y.
import { outlinesOf, triangulate, FLOOR } from "./viewer3d.js";

const M = 0.3048;  // metres per foot

const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
const num = (v) => { const r = Math.round(v * 1e5) / 1e5; return Object.is(r, -0) ? "0" : String(r); };
const token = (s) => String(s).replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "") || "Layer";

// Shared corners, so the importer gets connected faces it can merge (not loose triangles).
function welder() {
  const at = new Map(), pos = [];
  return {
    pos,
    add(x, y, z) {  // three.js feet -> metres, Z up
      const X = x * M, Y = -z * M, Z = y * M;
      const key = `${Math.round(X * 1e4)},${Math.round(Y * 1e4)},${Math.round(Z * 1e4)}`;
      let i = at.get(key);
      if (i === undefined) { i = pos.length / 3; at.set(key, i); pos.push(X, Y, Z); }
      return i;
    },
  };
}

// Outlines here are in plan feet seen from above with y up (x, -z), so "counter-clockwise" means
// what it does on paper and every face can be wound to point out of the solid.
const signed = (r) => { let a = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]); return a / 2; };
function tidy(r) {  // drop repeated corners (and a closing point that repeats the first)
  const out = [];
  for (const q of r) { const l = out[out.length - 1]; if (!l || Math.hypot(q[0] - l[0], q[1] - l[1]) > 1e-4) out.push(q); }
  while (out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) <= 1e-4) out.pop();
  return out;
}
const wind = (r, ccw) => ((signed(r) > 0) === ccw ? r : r.slice().reverse());

// A solid from its footprint: one rectangle per side, the outline on top and below.
// outer / holes: rings of [x, y] (y = -z); faces: arrays of welded corner indices.
function extrude(w, outer, holes, base, top, faces) {
  const O = wind(tidy(outer), true), H = holes.map((h) => wind(tidy(h), false)).filter((h) => h.length >= 3);
  if (O.length < 3) return;
  const at = ([x, y], h) => w.add(x, h, -y);
  // Pieces of one element that overlap or touch: a face drawn twice is kept once, and a face two
  // pieces share back to back (the seam between two boxes of one wall) is dropped, so they import
  // as one solid
  const seen = faces.seen || (faces.seen = new Map());  // corners -> [index in faces, loop]
  const loop = (f) => { const i = f.indexOf(Math.min(...f)); return [...f.slice(i), ...f.slice(0, i)].join(","); };
  const face = (ids) => {  // corners that welded together would make a broken face
    const f = ids.filter((v, i) => v !== ids[(i + 1) % ids.length]);
    if (f.length < 3 || new Set(f).size !== f.length) return;
    const key = [...f].sort((a, b) => a - b).join(","), had = seen.get(key);
    if (!had) { seen.set(key, [faces.length, loop(f)]); faces.push(f); }
    else if (had[1] !== loop(f) && faces[had[0]]) { faces[had[0]] = null; }  // back to back: a seam
  };
  for (const r of [O, ...H]) r.forEach((a, i) => { const b = r[(i + 1) % r.length]; face([at(a, base), at(b, base), at(b, top), at(a, top)]); });
  if (!H.length) {
    face(O.map((q) => at(q, top)));
    face(O.map((q) => at(q, base)).reverse());
    return;
  }
  // an outline with holes in it goes in as triangles (not every importer reads holed polygons)
  const all = [...O, ...H.flat()];
  for (const t of triangulate(O, H)) {
    const tri = signed(t.map((i) => all[i])) > 0 ? t : [t[0], t[2], t[1]];
    face(tri.map((i) => at(all[i], top)));
    face(tri.map((i) => at(all[i], base)).reverse());
  }
}
function prismFaces(p, w, faces) {
  for (const { outer, holes } of outlinesOf(p)) {
    const xy = (r) => r.map(([x, z]) => [x, -z]);
    extrude(w, xy(outer), holes.map(xy), p.base, p.top, faces);
  }
}
function panelFaces(p, w, faces) {  // a slab along a line, as thick as p.thick
  const A = [p.a[0], -p.a[1]], B = [p.b[0], -p.b[1]];
  const dx = B[0] - A[0], dy = B[1] - A[1], len = Math.hypot(dx, dy);
  if (len < 0.01 || p.top - p.base < 0.01) return;
  const nx = -dy / len * p.thick / 2, ny = dx / len * p.thick / 2;
  extrude(w, [[A[0] - nx, A[1] - ny], [B[0] - nx, B[1] - ny], [B[0] + nx, B[1] + ny], [A[0] + nx, A[1] + ny]], [], p.base, p.top, faces);
}

// options:
//   names:  {el: {type, name}}  e.g. {"v1:42": {type: "door", name: "Door 3"}}
//   groups: [[type, "Doors"], ...] the order and names of the type nodes
//   materials: {mat: {color: "#rrggbb", opacity, name}}
//   title:  the scene's name
//   lines:  include the flat floor lines (door swings, hatches) as edges
//   floor:  include a white floor under the model, the size of desc.bounds
export function toCollada(desc, { names = {}, groups = [], materials = {}, title = "daniclean", lines = true, floor = true } = {}) {
  // element -> material -> faces
  const els = new Map();
  const add = (el, mat, build, p) => {
    const key = el ?? "?";
    if (!els.has(key)) els.set(key, { w: welder(), mats: new Map() });
    const e = els.get(key);
    if (!e.mats.has(mat)) e.mats.set(mat, []);
    build(p, e.w, e.mats.get(mat));
  };
  // a piece with its own colour gets its own material ("wall|#ff0000")
  const matOf = (p) => (p.color ? `${p.mat}|${p.color}` : p.mat);
  for (const p of desc.prisms) add(p.el, matOf(p), prismFaces, p);
  for (const p of desc.panels) add(p.el, matOf(p), panelFaces, p);
  const look = (key) => {
    if (key === "floor") return { color: FLOOR, name: "Floor" };
    const [mat, color] = key.split("|"), m = materials[mat] || {};
    return color ? { ...m, color, name: `${m.name || mat} ${color}` } : m;
  };
  // the floor: one white rectangle under the outermost pieces, a group of its own
  let floorEl = null;
  if (floor && desc.bounds && els.size) {
    const [x0, z0, x1, z1] = desc.bounds, w = welder();
    const f = [w.add(x0, 0, z1), w.add(x1, 0, z1), w.add(x1, 0, z0), w.add(x0, 0, z0)];  // counter-clockwise from above
    if (x1 - x0 > 0.01 && z1 - z0 > 0.01) floorEl = { w, mats: new Map([["floor", [f]]]) };
  }

  const usedMats = new Set();
  for (const e of els.values()) for (const [mat, t] of e.mats) if (t.length) usedMats.add(mat);
  if (floorEl) usedMats.add("floor");

  const out = [];
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  out.push(`<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
  <asset>
    <contributor><authoring_tool>daniclean</authoring_tool></contributor>
    <created>${now}</created>
    <modified>${now}</modified>
    <unit name="meter" meter="1"/>
    <up_axis>Z_UP</up_axis>
  </asset>`);

  // materials, named after the type they paint
  out.push("  <library_effects>");
  for (const mat of usedMats) {
    const m = look(mat), hex = (m.color || "#cccccc").replace("#", "");
    const rgb = [0, 2, 4].map((i) => num(parseInt(hex.slice(i, i + 2), 16) / 255)).join(" ");
    const op = m.opacity == null ? 1 : m.opacity;
    out.push(`    <effect id="fx-${token(mat)}"><profile_COMMON><technique sid="common"><lambert>
      <diffuse><color sid="diffuse">${rgb} 1</color></diffuse>${op < 1 ? `
      <transparent opaque="A_ONE"><color>1 1 1 1</color></transparent><transparency><float>${num(op)}</float></transparency>` : ""}
    </lambert></technique></profile_COMMON></effect>`);
  }
  out.push("  </library_effects>", "  <library_materials>");
  for (const mat of usedMats) out.push(`    <material id="mat-${token(mat)}" name="${xml(look(mat).name || mat)}"><instance_effect url="#fx-${token(mat)}"/></material>`);
  out.push("  </library_materials>", "  <library_geometries>");

  // one geometry per element, one face list per material in it
  const nodes = new Map();  // type -> [node xml]
  let gi = 0;
  const label = (el) => names[el] || { type: "other", name: "Element" };
  const geometry = (id, name, e) => {  // -> the instance to put in a node, or null if empty
    const mats = [...e.mats].map(([m, f]) => [m, f.filter(Boolean)]).filter(([, f]) => f.length);
    if (!mats.length) return null;
    const nv = e.w.pos.length / 3;
    out.push(`    <geometry id="${id}" name="${xml(name)}"><mesh>
      <source id="${id}-pos"><float_array id="${id}-pos-arr" count="${e.w.pos.length}">${e.w.pos.map(num).join(" ")}</float_array>
        <technique_common><accessor source="#${id}-pos-arr" count="${nv}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <vertices id="${id}-vtx"><input semantic="POSITION" source="#${id}-pos"/></vertices>`);
    for (const [mat, f] of mats) {
      out.push(`      <polylist material="${token(mat)}" count="${f.length}"><input semantic="VERTEX" source="#${id}-vtx" offset="0"/><vcount>${f.map((x) => x.length).join(" ")}</vcount><p>${f.flat().join(" ")}</p></polylist>`);
    }
    out.push("    </mesh></geometry>");
    const binds = mats.map(([mat]) => `<instance_material symbol="${token(mat)}" target="#mat-${token(mat)}"/>`).join("");
    return `<instance_geometry url="#${id}"><bind_material><technique_common>${binds}</technique_common></bind_material></instance_geometry>`;
  };
  for (const [el, e] of els) {
    const id = `g${++gi}`, info = label(el), inst = geometry(id, info.name, e);
    if (!inst) continue;
    const groupName = (groups.find(([t]) => t === info.type) || [info.type, info.type])[1];
    if (!nodes.has(info.type)) nodes.set(info.type, []);
    nodes.get(info.type).push(`      <node id="n-${id}" name="${xml(info.name)}" layer="${xml(token(groupName))}">${inst}</node>`);
  }
  const floorInst = floorEl && geometry("floor", "Floor", floorEl);
  const floorNode = floorInst ? `    <node id="n-floor" name="Floor" layer="Floor">${floorInst}</node>` : "";

  // flat floor lines (door swings, hatches, outlines) as plain edges
  let lineNode = "";
  if (lines && desc.lines && desc.lines.length >= 4) {
    const w = welder(), idx = [];
    for (let i = 0; i + 3 < desc.lines.length; i += 4) {
      const a = w.add(desc.lines[i], 0, desc.lines[i + 1]), b = w.add(desc.lines[i + 2], 0, desc.lines[i + 3]);
      if (a !== b) idx.push(a, b);
    }
    if (idx.length) {
      const id = "floorlines", nv = w.pos.length / 3;
      out.push(`    <geometry id="${id}" name="Floor lines"><mesh>
      <source id="${id}-pos"><float_array id="${id}-pos-arr" count="${w.pos.length}">${w.pos.map(num).join(" ")}</float_array>
        <technique_common><accessor source="#${id}-pos-arr" count="${nv}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <vertices id="${id}-vtx"><input semantic="POSITION" source="#${id}-pos"/></vertices>
      <lines count="${idx.length / 2}"><input semantic="VERTEX" source="#${id}-vtx" offset="0"/><p>${idx.join(" ")}</p></lines>
    </mesh></geometry>`);
      lineNode = `    <node id="n-floorlines" name="Floor lines" layer="Floor_lines"><instance_geometry url="#${id}"/></node>`;
    }
  }
  out.push("  </library_geometries>");

  // the type nodes, in the legend's order, then anything else
  out.push(`  <library_visual_scenes>
    <visual_scene id="scene" name="${xml(title)}">`);
  const order = [...groups.map(([t]) => t).filter((t) => nodes.has(t)), ...[...nodes.keys()].filter((t) => !groups.some(([g]) => g === t))];
  for (const t of order) {
    const name = (groups.find(([g]) => g === t) || [t, t])[1];
    out.push(`    <node id="type-${token(t)}" name="${xml(name)}" layer="${xml(token(name))}">`, ...nodes.get(t), "    </node>");
  }
  if (floorNode) out.push(floorNode);
  if (lineNode) out.push(lineNode);
  out.push(`    </visual_scene>
  </library_visual_scenes>
  <scene><instance_visual_scene url="#scene"/></scene>
</COLLADA>
`);
  return out.join("\n");
}
