// daniclean 3D export: the model as a COLLADA (.dae) file, which SketchUp (File > Import), Blender,
// 3ds Max, Rhino and most other 3D tools open. Nothing is merged: every plan element is its own
// node (a group / component once imported), named like "Door 3", and sits in one node per type
// ("Doors", "Walls", ...), so clicking a wall picks that wall and not the whole building.
// Each element node also carries its type in COLLADA's layer attribute.
//
// desc: the scene the viewer shows (feet; x right, y up, z = plan down), with each prism and
// panel tagged with its element id (el). Output is in metres, Z up, plan north = +Y.
import { prism, panel } from "./viewer3d.js";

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

function trianglesOf(g, w) {
  const p = g.attributes.position.array, idx = g.index ? g.index.array : null;
  const n = idx ? idx.length : p.length / 3, out = [];
  for (let t = 0; t + 2 < n; t += 3) {
    const v = [0, 1, 2].map((k) => { const i = idx ? idx[t + k] : t + k; return w.add(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]); });
    if (v[0] !== v[1] && v[1] !== v[2] && v[0] !== v[2]) out.push(v[0], v[1], v[2]);  // drop slivers
  }
  return out;
}

// options:
//   names:  {el: {type, name}}  e.g. {"v1:42": {type: "door", name: "Door 3"}}
//   groups: [[type, "Doors"], ...] the order and names of the type nodes
//   materials: {mat: {color: "#rrggbb", opacity, name}}
//   title:  the scene's name
//   lines:  include the flat floor lines (door swings, hatches) as edges
export function toCollada(desc, { names = {}, groups = [], materials = {}, title = "daniclean", lines = true } = {}) {
  // element -> material -> triangles
  const els = new Map();
  const add = (el, mat, g) => {
    if (!g) return;
    const key = el ?? "?";
    if (!els.has(key)) els.set(key, { w: welder(), mats: new Map() });
    const e = els.get(key);
    if (!e.mats.has(mat)) e.mats.set(mat, []);
    const tris = trianglesOf(g, e.w);
    for (const v of tris) e.mats.get(mat).push(v);
    g.dispose();
  };
  // a piece with its own colour gets its own material ("wall|#ff0000")
  const matOf = (p) => (p.color ? `${p.mat}|${p.color}` : p.mat);
  for (const p of desc.prisms) add(p.el, matOf(p), prism(p));
  for (const p of desc.panels) add(p.el, matOf(p), panel(p));
  const look = (key) => {
    const [mat, color] = key.split("|"), m = materials[mat] || {};
    return color ? { ...m, color, name: `${m.name || mat} ${color}` } : m;
  };

  const usedMats = new Set();
  for (const e of els.values()) for (const [mat, t] of e.mats) if (t.length) usedMats.add(mat);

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

  // one geometry per element, one triangle set per material in it
  const nodes = new Map();  // type -> [node xml]
  let gi = 0;
  const label = (el) => names[el] || { type: "other", name: "Element" };
  for (const [el, e] of els) {
    const mats = [...e.mats].filter(([, t]) => t.length);
    if (!mats.length) continue;
    const id = `g${++gi}`, info = label(el), nv = e.w.pos.length / 3;
    out.push(`    <geometry id="${id}" name="${xml(info.name)}"><mesh>
      <source id="${id}-pos"><float_array id="${id}-pos-arr" count="${e.w.pos.length}">${e.w.pos.map(num).join(" ")}</float_array>
        <technique_common><accessor source="#${id}-pos-arr" count="${nv}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <vertices id="${id}-vtx"><input semantic="POSITION" source="#${id}-pos"/></vertices>`);
    for (const [mat, t] of mats) {
      out.push(`      <triangles material="${token(mat)}" count="${t.length / 3}"><input semantic="VERTEX" source="#${id}-vtx" offset="0"/><p>${t.join(" ")}</p></triangles>`);
    }
    out.push("    </mesh></geometry>");
    const binds = mats.map(([mat]) => `<instance_material symbol="${token(mat)}" target="#mat-${token(mat)}"/>`).join("");
    const groupName = (groups.find(([t]) => t === info.type) || [info.type, info.type])[1];
    if (!nodes.has(info.type)) nodes.set(info.type, []);
    nodes.get(info.type).push(`      <node id="n-${id}" name="${xml(info.name)}" layer="${xml(token(groupName))}"><instance_geometry url="#${id}"><bind_material><technique_common>${binds}</technique_common></bind_material></instance_geometry></node>`);
  }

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
  if (lineNode) out.push(lineNode);
  out.push(`    </visual_scene>
  </library_visual_scenes>
  <scene><instance_visual_scene url="#scene"/></scene>
</COLLADA>
`);
  return out.join("\n");
}
