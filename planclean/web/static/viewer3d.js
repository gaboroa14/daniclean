// daniclean 3D: turns the identified plan into a model you can orbit around or walk through.
// The plan side (app.js) sends a scene in feet: prisms (extruded outlines), panels (slabs along a
// line) and floor lines. Units: x right, y up, z toward the viewer (plan down = +z).
import * as THREE from "./vendor/three-bundle.js";

const MATS = {
  wall: { color: 0xf1efe9, roughness: 0.92 },
  column: { color: 0xe4e1d9, roughness: 0.9 },
  lowwall: { color: 0xe9e6de, roughness: 0.92 },
  door: { color: 0xb88a5a, roughness: 0.7 },
  window: { color: 0x9cc7e6, roughness: 0.05, metalness: 0.1, transparent: true, opacity: 0.28, depthWrite: false },
  glass: { color: 0x9cc7e6, roughness: 0.05, metalness: 0.1, transparent: true, opacity: 0.28, depthWrite: false },
  furniture: { color: 0xc9b9a6, roughness: 0.85 },
  counter: { color: 0xd8d2c6, roughness: 0.6 },
  tall: { color: 0xcfc3b2, roughness: 0.8 },
};

const GLASSY = new Set(["glass", "window"]);
export const FLOOR = "#ffffff";

// the colour each material is drawn in: its type's legend colour lifted a little (painted), or
// soft architectural whites and wood (plain)
// exact: types whose colour you picked yourself, drawn as picked (not lifted)
function tintOf(mat, colors, paint, exact) {
  const base = MATS[mat] || MATS.wall;
  if (!paint || !colors[mat]) return new THREE.Color(base.color);
  if (exact && exact.includes(mat)) return new THREE.Color(colors[mat]);
  return new THREE.Color(colors[mat]).lerp(new THREE.Color(0xffffff), GLASSY.has(mat) ? 0.1 : 0.22);
}
// the same, for an export that looks like the view: {mat: {color: "#rrggbb", opacity}}
export function materialsFor(colors, paint, exact = []) {
  const out = {};
  for (const mat of Object.keys(MATS)) {
    out[mat] = { color: "#" + tintOf(mat, colors, paint, exact).getHexString(), opacity: GLASSY.has(mat) ? (paint ? 0.38 : MATS.glass.opacity) : 1 };
  }
  return out;
}

export function createViewer(container, { dark = false, onStatus = () => {}, onPick = () => {}, onLock = () => {}, onGame = () => {}, colors = {}, paint = true, look = null } = {}) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 20000);
  const hemi = new THREE.HemisphereLight(0xffffff, 0x8d8a83, 1.25);
  const sun = new THREE.DirectionalLight(0xffffff, 2.1);
  sun.castShadow = true;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.6;
  scene.add(hemi, sun, sun.target);

  const orbit = new THREE.OrbitControls(camera, renderer.domElement);
  orbit.enableDamping = true;
  orbit.dampingFactor = 0.08;
  orbit.maxPolarAngle = Math.PI / 2 - 0.02;
  orbit.screenSpacePanning = true;
  const walk = new THREE.PointerLockControls(camera, renderer.domElement);

  let free = null, lastDesc = null, selGroup = null, selected = new Set(), game = null;
  let model = null, ground = null, bounds = null, mode = "orbit", eye = 5.2, running = false, last = 0;
  const keys = new Set();
  const opts = { shadows: true, floorLines: true, edges: true, paint };
  const tint = (mat) => tintOf(mat, colors, opts.paint, look && look.exact);
  // a mesh's colour: its piece's own colour if it has one, else its type's
  const colorOf = (ud) => (ud.color ? new THREE.Color(ud.color) : tint(ud.mat));
  scene.fog = new THREE.Fog(0xe9edf2, 400, 4000);

  // look: the design's colours, {sky, ground, line, edge, colors: {type: css colour}}
  function theme(isDark, newLook) {
    dark = isDark;
    if (newLook) look = newLook;
    if (game) return;  // it's night in there; the colours come back when the game ends
    const L = look || {};
    if (L.colors) Object.assign(colors, L.colors);
    scene.background = new THREE.Color(L.sky || (dark ? 0x1a1e25 : 0xe9edf2));
    scene.fog.color.copy(scene.background);
    if (selGroup) selGroup.traverse((o) => { if (o.material) o.material.color.set(L.pick || 0x2757cc); });
    if (model) model.traverse((o) => {
      if (o.userData.kind === "lines") o.material.color.set(L.line || (dark ? 0x9aa3ad : 0x6b6f76));
      if (o.userData.kind === "edges") o.material.color.set(L.edge || (dark ? 0x0d0f12 : 0x50545b));
      if (o.userData.kind === "mesh") o.material.color.copy(colorOf(o.userData));
    });
  }

  function resize() {
    const w = container.clientWidth || 1, h = container.clientHeight || 1;
    renderer.setSize(w, h, false);
    renderer.domElement.style.width = w + "px";
    renderer.domElement.style.height = h + "px";
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  const ro = new ResizeObserver(resize);
  ro.observe(container);

  function dispose3(o) {
    o.traverse((c) => { if (c.geometry) c.geometry.dispose(); if (c.material) c.material.dispose(); });
  }

  // keep: leave the camera where it is (an edit, not a new drawing)
  function show(desc, { keep = false } = {}) {
    if (game) endZombies("quiet");
    if (model) { scene.remove(model); dispose3(model); }
    if (ground) { scene.remove(ground); dispose3(ground); }
    clearSelection();
    model = new THREE.Group();
    bounds = desc.bounds;  // [x0, z0, x1, z1] in feet
    eye = desc.eye || 5.2;
    free = null; lastDesc = desc;  // floor map for picking where to stand, built when first needed
    // one merged mesh per material; each keeps which triangles belong to which plan element
    // (parts: [{el, start, count}] in triangles), so a click can pick out a single element
    // (a piece with its own colour gets a mesh of its own)
    const byMat = new Map();
    const add = (p, g) => {
      const key = p.color ? `${p.mat}|${p.color}` : p.mat;
      if (!byMat.has(key)) byMat.set(key, { mat: p.mat, color: p.color || null, list: [] });
      const flat = g.index ? g.toNonIndexed() : g;
      if (flat !== g) g.dispose();
      byMat.get(key).list.push({ g: flat, el: p.el });
    };

    for (const p of desc.prisms) {
      const g = prism(p);
      if (g) add(p, g);
    }
    for (const p of desc.panels) add(p, panel(p));

    let tris = 0;
    for (const { mat, color, list } of byMat.values()) {
      const geoms = list.map((x) => x.g), parts = [];
      let at = 0;
      for (const x of list) {
        x.g.deleteAttribute("uv");
        const n = x.g.attributes.position.count / 3;
        parts.push({ el: x.el, start: at, count: n });
        at += n;
      }
      const merged = THREE.mergeGeometries(geoms, false);
      geoms.forEach((g) => g.dispose());
      if (!merged) continue;
      merged.computeBoundingSphere();
      tris += merged.attributes.position.count / 3;
      const m = new THREE.Mesh(merged, new THREE.MeshStandardMaterial({ ...(MATS[mat] || MATS.wall), side: THREE.DoubleSide }));
      m.userData.mat = mat;
      m.userData.color = color;
      m.material.color.copy(colorOf(m.userData));
      if (GLASSY.has(mat) && opts.paint) m.material.opacity = 0.38;
      m.userData.parts = parts;
      m.castShadow = !GLASSY.has(mat);
      m.receiveShadow = true;
      m.userData.kind = "mesh";
      model.add(m);
      if (!GLASSY.has(mat)) {
        const e = new THREE.LineSegments(new THREE.EdgesGeometry(merged, 28), new THREE.LineBasicMaterial({ transparent: true, opacity: 0.55 }));
        e.userData.kind = "edges";
        model.add(e);
      }
    }
    if (desc.lines.length) {
      const pos = new Float32Array(desc.lines.length / 2 * 3);
      for (let i = 0, j = 0; i < desc.lines.length; i += 2, j += 3) { pos[j] = desc.lines[i]; pos[j + 1] = 0.03; pos[j + 2] = desc.lines[i + 1]; }
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ transparent: true, opacity: 0.8 }));
      l.userData.kind = "lines";
      model.add(l);
    }
    scene.add(model);

    // the floor: a plain white rectangle under the outermost pieces, nothing past them
    const [x0, z0, x1, z1] = bounds;
    const w = Math.max(x1 - x0, 10), d = Math.max(z1 - z0, 10), cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    ground = new THREE.Mesh(new THREE.PlaneGeometry(Math.max(x1 - x0, 0.1), Math.max(z1 - z0, 0.1)), new THREE.MeshStandardMaterial({ color: FLOOR, roughness: 1 }));
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(cx, 0, cz);
    ground.receiveShadow = true;
    scene.add(ground);

    // sun from the south-east, shadow box around the model
    const span = Math.hypot(w, d);
    sun.position.set(cx + span * 0.45, span * 0.8, cz + span * 0.6);
    sun.target.position.set(cx, 0, cz);
    const sc = sun.shadow.camera;
    sc.left = -span * 0.75; sc.right = span * 0.75; sc.top = span * 0.75; sc.bottom = -span * 0.75;
    sc.near = 1; sc.far = span * 3;
    sun.shadow.mapSize.set(span > 300 ? 4096 : 2048, span > 300 ? 4096 : 2048);
    sc.updateProjectionMatrix();
    scene.fog.near = span * 2; scene.fog.far = span * 8;
    camera.far = span * 20; camera.updateProjectionMatrix();

    theme(dark);
    apply();
    if (!keep) resetView();
    onStatus(`${Math.round(tris).toLocaleString()} triangles`);
  }

  function apply() {
    if (game) return;
    renderer.shadowMap.enabled = opts.shadows;
    sun.castShadow = opts.shadows;
    if (model) model.traverse((o) => {
      if (o.userData.kind === "lines") o.visible = opts.floorLines;
      if (o.userData.kind === "edges") o.visible = opts.edges;
      if (o.userData.kind === "mesh") {
        o.material.color.copy(colorOf(o.userData));
        if (GLASSY.has(o.userData.mat)) o.material.opacity = opts.paint ? 0.38 : MATS.glass.opacity;
      }
      if (o.material) o.material.needsUpdate = true;
    });
  }

  // ---------- picking ----------
  // A click (not a drag) on the model in orbit mode picks the plan element under the cursor;
  // Shift / Ctrl / Cmd adds to or takes from the selection. The page decides what's selected.
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  let downAt = null;
  const dom = renderer.domElement;
  dom.addEventListener("pointerdown", (ev) => { downAt = ev.button === 0 ? [ev.clientX, ev.clientY] : null; });
  dom.addEventListener("pointerup", (ev) => {
    const d = downAt;
    downAt = null;
    if (!d || ev.button !== 0 || mode !== "orbit" || !model) return;
    if (Math.hypot(ev.clientX - d[0], ev.clientY - d[1]) > 5) return;  // that was an orbit
    onPick(pickAt(ev.clientX, ev.clientY), ev.shiftKey || ev.ctrlKey || ev.metaKey);
  });
  function pickAt(cx, cy) {
    const r = dom.getBoundingClientRect();
    ndc.set(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const meshes = model.children.filter((o) => o.userData.kind === "mesh" && o.visible);
    for (const hit of ray.intersectObjects(meshes, false)) {
      const el = partAt(hit.object.userData.parts, hit.faceIndex);
      if (el != null) return el;
    }
    return null;
  }
  function clearSelection() {
    if (selGroup) { scene.remove(selGroup); dispose3(selGroup); selGroup = null; }
  }
  // Highlight these elements: a see-through wash over their faces and their outline drawn on
  // top of everything, so a door stays visible behind a wall.
  function select(ids) {
    selected = new Set(ids || []);
    clearSelection();
    if (!model || !selected.size) return;
    const chunks = [];
    let n = 0;
    for (const m of model.children) {
      if (m.userData.kind !== "mesh") continue;
      const arr = m.geometry.attributes.position.array;
      for (const p of m.userData.parts) if (selected.has(p.el)) { chunks.push(arr.subarray(p.start * 9, (p.start + p.count) * 9)); n += p.count * 9; }
    }
    if (!n) return;
    const pos = new Float32Array(n);
    let o = 0;
    for (const c of chunks) { pos.set(c, o); o += c.length; }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const color = (look && look.pick) || 0x2757cc;
    const fill = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.32, depthWrite: false,
      side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(g, 28), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95, depthTest: false }));
    fill.renderOrder = 9; edges.renderOrder = 10;
    selGroup = new THREE.Group();
    selGroup.add(fill, edges);
    scene.add(selGroup);
  }

  function resetView(kind = "iso") {
    if (!bounds) return;
    const [x0, z0, x1, z1] = bounds, cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const span = Math.max(Math.hypot(x1 - x0, z1 - z0), 20);
    setMode("orbit");
    if (kind === "top") camera.position.set(cx, span * 1.15, cz + 0.01);
    else camera.position.set(cx + span * 0.55, span * 0.55, cz + span * 0.75);
    orbit.target.set(cx, 0, cz);
    orbit.update();
  }

  function setMode(m) {
    if (game && m !== "walk") endZombies("mode");
    if (m === mode) return;
    mode = m;
    orbit.enabled = m === "orbit";
    if (m === "walk") {
      // stand in an open spot inside the building, near where the orbit camera was looking,
      // facing the longest clear view; never inside a wall or in the gap between two
      const t = orbit.target.clone();
      const dir = new THREE.Vector3().subVectors(t, camera.position).setY(0).normalize();
      if (!free && lastDesc) free = floorMap(lastDesc, bounds, eye);
      const sp = free && spawn(free, t.x, t.z);
      if (sp) {
        camera.position.set(sp.x, eye, sp.z);
        camera.lookAt(sp.x + sp.dx * 10, eye, sp.z + sp.dz * 10);
      } else {
        camera.position.set(t.x - dir.x * 8, eye, t.z - dir.z * 8);
        camera.lookAt(t.x + dir.x * 10, eye, t.z + dir.z * 10);
      }
    } else {
      walk.unlock();
      const fwd = new THREE.Vector3();
      camera.getWorldDirection(fwd);
      orbit.target.copy(camera.position).addScaledVector(fwd.setY(0).normalize(), 15).setY(0);
      orbit.update();
    }
  }

  // W A S D / arrows move (walking, or flying the orbit camera), Q / E go down / up, Shift is faster
  const MOVE_KEYS = ["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright", "shift", "q", "e"];
  const onKey = (ev) => {
    const k = ev.key.toLowerCase();
    if (!MOVE_KEYS.includes(k)) return;
    if (ev.type === "keyup") { keys.delete(k); return; }
    if (!running || ev.ctrlKey || ev.metaKey || ev.altKey || ev.target.matches?.("input, select, textarea, [contenteditable]")) return;
    keys.add(k);
    ev.preventDefault();
  };
  window.addEventListener("blur", () => keys.clear());
  window.addEventListener("keydown", onKey);
  window.addEventListener("keyup", onKey);
  // pointer lock needs a click on the view; asking without one just fails quietly
  const lock = () => { try { const r = renderer.domElement.requestPointerLock(); if (r && r.catch) r.catch(() => {}); } catch { /* not now */ } };
  // walking: a click takes the mouse; then a click picks what the crosshair is on and lets the
  // mouse go, so its card can be edited; clicking the view again carries on walking
  renderer.domElement.addEventListener("click", () => {
    if (mode !== "walk") return;
    if (!walk.isLocked) { lock(); return; }
    if (game) return;  // the game shoots on mousedown
    const r = dom.getBoundingClientRect(), el = model ? pickAt(r.left + r.width / 2, r.top + r.height / 2) : null;
    onPick(el, false);
    if (el != null) walk.unlock();
  });
  // (three.js fires these before it updates isLocked, so tell the page a moment later)
  walk.addEventListener("lock", () => setTimeout(() => onLock(true)));
  walk.addEventListener("unlock", () => { keys.clear(); setTimeout(() => onLock(false)); });

  // ---------- after dark ----------
  // Typing "zombie" while walking turns the model into a night-time zombie shooter (zombies.js).
  // Typing it again, or losing and choosing to leave, brings the model back as it was.
  let typed = "", gameLoading = false, saved = null;
  const onType = (ev) => {
    if (ev.type === "keydown" && !ev.repeat && /^[a-z]$/i.test(ev.key) && !ev.ctrlKey && !ev.metaKey && !ev.altKey
      && !ev.target.matches?.("input, select, textarea, [contenteditable]")) {
      typed = (typed + ev.key.toLowerCase()).slice(-6);
      if (typed === "zombie") {
        typed = "";
        if (game) { endZombies("word"); ev.stopPropagation(); return; }
        if (running && mode === "walk") startZombies(audio());
      }
    }
    if (game && !ev.target.matches?.("input, select, textarea, [contenteditable]")) game.key(ev);
  };
  window.addEventListener("keydown", onType, true);
  window.addEventListener("keyup", onType, true);
  // browsers only allow sound that starts during a key press or click, so make it here
  const audio = () => {
    try { const AC = window.AudioContext || window.webkitAudioContext, ac = new AC(); if (ac.resume) ac.resume().catch(() => {}); return ac; } catch { return null; }
  };
  function startZombies(ac) {
    if (game || gameLoading || !model || !lastDesc) { if (ac) ac.close().catch(() => {}); return; }
    gameLoading = true;
    import("./zombies.js").then(({ startGame }) => {
      gameLoading = false;
      if (game || mode !== "walk" || !running || !model) { if (ac) ac.close().catch(() => {}); return; }
      saved = {
        background: scene.background, fog: scene.fog, exposure: renderer.toneMappingExposure, fov: camera.fov,
        hemi: [hemi.color.clone(), hemi.groundColor.clone(), hemi.intensity], sun: [sun.color.clone(), sun.intensity],
      };
      keys.clear();
      onPick(null, false);
      game = startGame({
        scene, camera, renderer, container, walk, model, ground, desc: lastDesc, bounds, eye, hemi, sun, partAt, audio: ac,
        exit: () => { endZombies("exit"); resetView(); },
        restart: () => { const ac = audio(); lock(); endZombies("quiet"); show(lastDesc, { keep: true }); startZombies(ac); },
      });
      onGame(true);
    }).catch((err) => { gameLoading = false; if (ac) ac.close().catch(() => {}); onStatus("The night didn't come: " + err.message); });
  }
  function endZombies(how) {
    if (!game) return;
    const g = game;
    game = null;
    try { g.dispose(); } catch (err) { console.error(err); }
    scene.background = saved.background; scene.fog = saved.fog;
    renderer.toneMappingExposure = saved.exposure;
    camera.fov = saved.fov; camera.updateProjectionMatrix();
    hemi.color.copy(saved.hemi[0]); hemi.groundColor.copy(saved.hemi[1]); hemi.intensity = saved.hemi[2];
    sun.color.copy(saved.sun[0]); sun.intensity = saved.sun[1];
    const e = new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ");  // undo the death roll
    e.z = 0;
    camera.quaternion.setFromEuler(e);
    camera.position.y = eye;
    keys.clear();
    if (how !== "quiet" && lastDesc) show(lastDesc, { keep: true });  // whole windows, day colours
    onGame(false, how);
  }

  const fwd = new THREE.Vector3(), side = new THREE.Vector3(), step = new THREE.Vector3(), UP = new THREE.Vector3(0, 1, 0);
  function frame(t) {
    if (!running) return;
    requestAnimationFrame(frame);
    const dt = Math.min((t - last) / 1000 || 0, 0.1);
    last = t;
    const f = (keys.has("w") || keys.has("arrowup") ? 1 : 0) - (keys.has("s") || keys.has("arrowdown") ? 1 : 0);
    const r = (keys.has("d") || keys.has("arrowright") ? 1 : 0) - (keys.has("a") || keys.has("arrowleft") ? 1 : 0);
    const u = (keys.has("e") ? 1 : 0) - (keys.has("q") ? 1 : 0);
    if (game) game.update(dt);
    else if (mode === "walk") {
      const speed = (keys.has("shift") ? 31.5 : 11.25) * dt;  // ft/s
      if (f) walk.moveForward(f * speed);
      if (r) walk.moveRight(r * speed);
      if (u) camera.position.y = Math.max(1, camera.position.y + u * speed);
    } else {
      // fly: move the camera and the point it orbits together, level with the ground, faster
      // the farther out you are
      if (f || r || u) {
        const speed = Math.max(12, camera.position.distanceTo(orbit.target) * 0.8) * (keys.has("shift") ? 3 : 1) * dt;
        camera.getWorldDirection(fwd).setY(0);
        if (fwd.lengthSq() < 1e-4) fwd.copy(camera.up).applyQuaternion(camera.quaternion).setY(0);  // looking straight down
        fwd.normalize();
        side.crossVectors(fwd, UP);
        step.set(0, 0, 0).addScaledVector(fwd, f * speed).addScaledVector(side, r * speed).addScaledVector(UP, u * speed);
        camera.position.add(step);
        orbit.target.add(step);
      }
      orbit.update();
    }
    renderer.render(scene, camera);
  }

  return {
    show,
    theme,
    resetView,
    setMode: (m) => { setMode(m); if (m === "walk") lock(); },
    get mode() { return mode; },
    get locked() { return walk.isLocked; },
    select,
    get selected() { return [...selected]; },
    // feet of open floor around a point (for checks); Infinity off the map
    clearanceAt(x, z) { if (!free && lastDesc) free = floorMap(lastDesc, bounds, eye); return free ? clearance(free, x, z) : Infinity; },
    get position() { return [camera.position.x, camera.position.y, camera.position.z]; },
    set(o) { Object.assign(opts, o); apply(); },
    start() { if (!running) { running = true; resize(); requestAnimationFrame(frame); } },
    stop() { endZombies("quiet"); running = false; walk.unlock(); },
    get playing() { return !!game; },
    get game() { return game; },  // for scripted checks
    snapshot() { renderer.render(scene, camera); return renderer.domElement.toDataURL("image/png"); },
    dispose() {
      endZombies("quiet");
      running = false; ro.disconnect();
      window.removeEventListener("keydown", onKey); window.removeEventListener("keyup", onKey);
      window.removeEventListener("keydown", onType, true); window.removeEventListener("keyup", onType, true);
      if (model) dispose3(model);
      renderer.dispose(); renderer.domElement.remove();
    },
  };
}

// ---------- geometry ----------
function partAt(parts, tri) {  // which element a triangle of a merged mesh belongs to
  if (!parts || tri == null) return null;
  let lo = 0, hi = parts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, p = parts[mid];
    if (tri < p.start) hi = mid - 1;
    else if (tri >= p.start + p.count) lo = mid + 1;
    else return p.el ?? null;
  }
  return null;
}
function area(pts) {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j][0] - pts[i][0]) * (pts[j][1] + pts[i][1]);
  return a / 2;
}
function inside(p, poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

// ---------- where you can stand ----------
// A grid over the plan marking everything you'd bump into at body height (walls, columns,
// window sills, glass, door leaves, furniture), the distance from each open cell to the nearest
// of those, and whether a cell has something solid on all four sides (inside the building).
function floorMap(desc, bounds, eye) {
  const pad = 8;
  const X0 = bounds[0] - pad, Z0 = bounds[1] - pad;
  const W = bounds[2] - bounds[0] + 2 * pad, D = bounds[3] - bounds[1] + 2 * pad;
  let c = 0.4;
  while ((W / c) * (D / c) > 1.2e6) c *= 1.4;
  const nx = Math.max(1, Math.ceil(W / c)), nz = Math.max(1, Math.ceil(D / c));
  const occ = new Uint8Array(nx * nz);
  const mark = (x, z) => {
    const i = Math.floor((x - X0) / c), j = Math.floor((z - Z0) / c);
    if (i >= 0 && j >= 0 && i < nx && j < nz) occ[j * nx + i] = 1;
  };
  const line = (a, b) => {  // every cell the segment touches, so thin walls stay closed
    const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (c * 0.5)) + 1;
    for (let k = 0; k <= n; k++) mark(a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n);
  };
  const blocks = (p) => p.base < eye && p.top > 0.3;
  for (const p of desc.prisms) {
    if (!blocks(p)) continue;
    const rings = p.rings.filter((r) => r.length >= 3);
    if (!rings.length) continue;
    let zmin = Infinity, zmax = -Infinity;
    for (const r of rings) for (const q of r) { zmin = Math.min(zmin, q[1]); zmax = Math.max(zmax, q[1]); }
    const j0 = Math.max(0, Math.floor((zmin - Z0) / c)), j1 = Math.min(nz - 1, Math.floor((zmax - Z0) / c));
    for (let j = j0; j <= j1; j++) {  // scanline fill, even-odd so holes stay open
      const zc = Z0 + (j + 0.5) * c, xs = [];
      for (const r of rings) for (let a = 0, b = r.length - 1; a < r.length; b = a++) {
        const [xa, za] = r[a], [xb, zb] = r[b];
        if ((za > zc) !== (zb > zc)) xs.push(xa + (zc - za) * (xb - xa) / (zb - za));
      }
      xs.sort((u, v) => u - v);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const i0 = Math.max(0, Math.floor((xs[k] - X0) / c)), i1 = Math.min(nx - 1, Math.floor((xs[k + 1] - X0) / c));
        for (let i = i0; i <= i1; i++) occ[j * nx + i] = 1;
      }
    }
    for (const r of rings) for (let a = 0, b = r.length - 1; a < r.length; b = a++) line(r[b], r[a]);
  }
  for (const p of desc.panels) if (blocks(p)) line(p.a, p.b);

  // distance to the nearest solid cell (chamfer), in feet
  const dist = new Float32Array(nx * nz);
  const BIG = 1e9, d1 = c, d2 = c * Math.SQRT2;
  for (let k = 0; k < occ.length; k++) dist[k] = occ[k] ? 0 : BIG;
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i; let v = dist[k];
    if (!v) continue;
    if (i > 0) v = Math.min(v, dist[k - 1] + d1);
    if (j > 0) {
      v = Math.min(v, dist[k - nx] + d1);
      if (i > 0) v = Math.min(v, dist[k - nx - 1] + d2);
      if (i < nx - 1) v = Math.min(v, dist[k - nx + 1] + d2);
    }
    dist[k] = v;
  }
  for (let j = nz - 1; j >= 0; j--) for (let i = nx - 1; i >= 0; i--) {
    const k = j * nx + i; let v = dist[k];
    if (!v) continue;
    if (i < nx - 1) v = Math.min(v, dist[k + 1] + d1);
    if (j < nz - 1) {
      v = Math.min(v, dist[k + nx] + d1);
      if (i < nx - 1) v = Math.min(v, dist[k + nx + 1] + d2);
      if (i > 0) v = Math.min(v, dist[k + nx - 1] + d2);
    }
    dist[k] = v;
  }
  // enclosed: something solid to the left, right, above and below
  const sides = new Uint8Array(nx * nz);
  for (let j = 0; j < nz; j++) {
    let seen = false;
    for (let i = 0; i < nx; i++) { const k = j * nx + i; if (occ[k]) seen = true; else if (seen) sides[k] |= 1; }
    seen = false;
    for (let i = nx - 1; i >= 0; i--) { const k = j * nx + i; if (occ[k]) seen = true; else if (seen) sides[k] |= 2; }
  }
  for (let i = 0; i < nx; i++) {
    let seen = false;
    for (let j = 0; j < nz; j++) { const k = j * nx + i; if (occ[k]) seen = true; else if (seen) sides[k] |= 4; }
    seen = false;
    for (let j = nz - 1; j >= 0; j--) { const k = j * nx + i; if (occ[k]) seen = true; else if (seen) sides[k] |= 8; }
  }
  return { X0, Z0, c, nx, nz, occ, dist, sides, any: occ.some((v) => v) };
}
function clearance(m, x, z) {
  const i = Math.floor((x - m.X0) / m.c), j = Math.floor((z - m.Z0) / m.c);
  if (i < 0 || j < 0 || i >= m.nx || j >= m.nz) return Infinity;
  return m.dist[j * m.nx + i];
}
// Best place to stand: inside the building with room around you (a gap between two wall faces
// is far too narrow to qualify), as close as possible to (tx, tz).
function spawn(m, tx, tz) {
  if (!m.any) return null;
  const { X0, Z0, c, nx, nz, dist, sides } = m;
  let best = -Infinity, bi = -1;
  for (const need of [2.5, 1.5]) {
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const k = j * nx + i, d = dist[k];
      if (d < need) continue;
      const x = X0 + (i + 0.5) * c, z = Z0 + (j + 0.5) * c;
      const score = Math.min(d, 6) + (sides[k] === 15 ? 12 : 0) - 0.03 * Math.hypot(x - tx, z - tz);
      if (score > best) { best = score; bi = k; }
    }
    if (bi >= 0) break;
  }
  if (bi < 0) return null;
  const x = X0 + (bi % nx + 0.5) * c, z = Z0 + (Math.floor(bi / nx) + 0.5) * c;
  // face into the building: the deepest view that still ends at a wall (not out into nothing)
  let bd = -1, dx = 0, dz = -1;
  for (let a = 0; a < 32; a++) {
    const ux = Math.cos(a * Math.PI / 16), uz = Math.sin(a * Math.PI / 16);
    let r = 0, hit = false;
    while (r < 150) {
      r += c;
      const i = Math.floor((x + ux * r - X0) / c), j = Math.floor((z + uz * r - Z0) / c);
      if (i < 0 || j < 0 || i >= nx || j >= nz) break;
      if (m.occ[j * nx + i]) { hit = true; break; }
    }
    const score = hit ? Math.min(r, 80) : 1;
    if (score > bd) { bd = score; dx = ux; dz = uz; }
  }
  return { x, z, dx, dz, inside: sides[bi] === 15, room: dist[bi] };
}

// p: {rings: [[[x, z], ...], ...], base, top}. Rings inside another ring are holes.
// -> [{outer, holes}], biggest first; [] if there is nothing to build
export function outlinesOf(p) {
  const rings = p.rings.filter((r) => r.length >= 3 && Math.abs(area(r)) > 0.01);
  if (!rings.length || p.top - p.base < 0.01) return [];
  const outer = [], holes = new Map();
  rings.sort((a, b) => Math.abs(area(b)) - Math.abs(area(a)));
  for (const r of rings) {
    const host = outer.find((o) => inside(r[0], o) && inside(r[Math.floor(r.length / 2)], o));
    if (host) holes.get(host).push(r); else { outer.push(r); holes.set(r, []); }
  }
  return outer.map((o) => ({ outer: o, holes: holes.get(o) }));
}
// triangles of a flat outline with holes: index triples into [...outer, ...holes.flat()]
export function triangulate(outer, holes) {
  const v = (r) => r.map(([x, y]) => new THREE.Vector2(x, y));
  return THREE.ShapeUtils.triangulateShape(v(outer), holes.map(v));
}
export function prism(p) {
  const outlines = outlinesOf(p);
  if (!outlines.length) return null;
  const shapes = outlines.map(({ outer, holes }) => {
    const s = new THREE.Shape(outer.map(([x, z]) => new THREE.Vector2(x, -z)));
    for (const h of holes) s.holes.push(new THREE.Path(h.map(([x, z]) => new THREE.Vector2(x, -z))));
    return s;
  });
  const g = new THREE.ExtrudeGeometry(shapes, { depth: p.top - p.base, bevelEnabled: false, curveSegments: 1 });
  g.rotateX(-Math.PI / 2);
  g.translate(0, p.base, 0);
  return g;
}

// p: {a: [x, z], b: [x, z], base, top, thick}
export function panel(p) {
  const dx = p.b[0] - p.a[0], dz = p.b[1] - p.a[1];
  const len = Math.hypot(dx, dz);
  const g = new THREE.BoxGeometry(Math.max(len, 0.01), Math.max(p.top - p.base, 0.01), p.thick);
  g.rotateY(-Math.atan2(dz, dx));
  g.translate((p.a[0] + p.b[0]) / 2, (p.base + p.top) / 2, (p.a[1] + p.b[1]) / 2);
  return g;
}
