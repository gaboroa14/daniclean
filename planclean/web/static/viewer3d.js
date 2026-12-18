// daniclean 3D: turns the identified plan into a model you can orbit around or walk through.
// The plan side (app.js) sends a scene in feet: prisms (extruded outlines), panels (slabs along a
// line) and floor lines. Units: x right, y up, z toward the viewer (plan down = +z).
import * as THREE from "./vendor/three-bundle.js";

const MATS = {
  wall: { color: 0xf1efe9, roughness: 0.92 },
  column: { color: 0xe4e1d9, roughness: 0.9 },
  lowwall: { color: 0xe9e6de, roughness: 0.92 },
  door: { color: 0xb88a5a, roughness: 0.7 },
  glass: { color: 0x9cc7e6, roughness: 0.05, metalness: 0.1, transparent: true, opacity: 0.28, depthWrite: false },
  furniture: { color: 0xc9b9a6, roughness: 0.85 },
  counter: { color: 0xd8d2c6, roughness: 0.6 },
  tall: { color: 0xcfc3b2, roughness: 0.8 },
};

export function createViewer(container, { dark = false, onStatus = () => {} } = {}) {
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

  let model = null, ground = null, bounds = null, mode = "orbit", eye = 5.2, running = false, last = 0;
  const keys = new Set();
  const opts = { shadows: true, floorLines: true, edges: true };
  scene.fog = new THREE.Fog(0xe9edf2, 400, 4000);

  function theme(isDark) {
    dark = isDark;
    scene.background = new THREE.Color(dark ? 0x1a1e25 : 0xe9edf2);
    scene.fog.color.copy(scene.background);
    if (ground) ground.material.color.set(dark ? 0x2a2f37 : 0xfbfbf9);
    if (model) model.traverse((o) => {
      if (o.userData.kind === "lines") o.material.color.set(dark ? 0x9aa3ad : 0x6b6f76);
      if (o.userData.kind === "edges") o.material.color.set(dark ? 0x0d0f12 : 0x50545b);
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

  function show(desc) {
    if (model) { scene.remove(model); dispose3(model); }
    if (ground) { scene.remove(ground); dispose3(ground); }
    model = new THREE.Group();
    bounds = desc.bounds;  // [x0, z0, x1, z1] in feet
    eye = desc.eye || 5.2;
    const byMat = new Map();
    const add = (mat, g) => { if (!byMat.has(mat)) byMat.set(mat, []); byMat.get(mat).push(g.index ? g.toNonIndexed() : g); };

    for (const p of desc.prisms) {
      const g = prism(p);
      if (g) add(p.mat, g);
    }
    for (const p of desc.panels) add(p.mat, panel(p));

    let tris = 0;
    for (const [mat, geoms] of byMat) {
      for (const g of geoms) { g.deleteAttribute("uv"); }
      const merged = THREE.mergeGeometries(geoms, false);
      geoms.forEach((g) => g.dispose());
      if (!merged) continue;
      merged.computeBoundingSphere();
      tris += merged.attributes.position.count / 3;
      const m = new THREE.Mesh(merged, new THREE.MeshStandardMaterial({ ...(MATS[mat] || MATS.wall), side: THREE.DoubleSide }));
      m.castShadow = mat !== "glass";
      m.receiveShadow = true;
      m.userData.kind = "mesh";
      model.add(m);
      if (mat !== "glass") {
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

    const [x0, z0, x1, z1] = bounds;
    const w = Math.max(x1 - x0, 10), d = Math.max(z1 - z0, 10), cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    ground = new THREE.Mesh(new THREE.PlaneGeometry(w * 3, d * 3), new THREE.MeshStandardMaterial({ roughness: 1 }));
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
    resetView();
    onStatus(`${Math.round(tris).toLocaleString()} triangles`);
  }

  function apply() {
    renderer.shadowMap.enabled = opts.shadows;
    sun.castShadow = opts.shadows;
    if (model) model.traverse((o) => {
      if (o.userData.kind === "lines") o.visible = opts.floorLines;
      if (o.userData.kind === "edges") o.visible = opts.edges;
      if (o.material) o.material.needsUpdate = true;
    });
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
    if (m === mode) return;
    mode = m;
    orbit.enabled = m === "orbit";
    if (m === "walk") {
      // stand where the orbit camera was looking, at eye height, facing the same way
      const t = orbit.target.clone();
      const dir = new THREE.Vector3().subVectors(t, camera.position).setY(0).normalize();
      camera.position.set(t.x - dir.x * 8, eye, t.z - dir.z * 8);
      camera.lookAt(t.x + dir.x * 10, eye, t.z + dir.z * 10);
    } else {
      walk.unlock();
      const fwd = new THREE.Vector3();
      camera.getWorldDirection(fwd);
      orbit.target.copy(camera.position).addScaledVector(fwd.setY(0).normalize(), 15).setY(0);
      orbit.update();
    }
  }

  const onKey = (ev) => {
    if (mode !== "walk") return;
    const k = ev.key.toLowerCase();
    if (["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright", "shift", "q", "e"].includes(k)) {
      if (ev.type === "keydown") keys.add(k); else keys.delete(k);
      ev.preventDefault();
    }
  };
  window.addEventListener("keydown", onKey);
  window.addEventListener("keyup", onKey);
  // pointer lock needs a click on the view; asking without one just fails quietly
  const lock = () => { try { const r = renderer.domElement.requestPointerLock(); if (r && r.catch) r.catch(() => {}); } catch { /* not now */ } };
  renderer.domElement.addEventListener("click", () => { if (mode === "walk" && !walk.isLocked) lock(); });
  walk.addEventListener("unlock", () => keys.clear());

  function frame(t) {
    if (!running) return;
    requestAnimationFrame(frame);
    const dt = Math.min((t - last) / 1000 || 0, 0.1);
    last = t;
    if (mode === "walk") {
      const speed = (keys.has("shift") ? 21 : 7.5) * dt;  // ft/s
      const f = (keys.has("w") || keys.has("arrowup") ? 1 : 0) - (keys.has("s") || keys.has("arrowdown") ? 1 : 0);
      const r = (keys.has("d") || keys.has("arrowright") ? 1 : 0) - (keys.has("a") || keys.has("arrowleft") ? 1 : 0);
      if (f) walk.moveForward(f * speed);
      if (r) walk.moveRight(r * speed);
      if (keys.has("e")) camera.position.y += speed;
      if (keys.has("q")) camera.position.y = Math.max(1, camera.position.y - speed);
    } else orbit.update();
    renderer.render(scene, camera);
  }

  return {
    show,
    theme,
    resetView,
    setMode: (m) => { setMode(m); if (m === "walk") lock(); },
    get mode() { return mode; },
    set(o) { Object.assign(opts, o); apply(); },
    start() { if (!running) { running = true; resize(); requestAnimationFrame(frame); } },
    stop() { running = false; walk.unlock(); },
    snapshot() { renderer.render(scene, camera); return renderer.domElement.toDataURL("image/png"); },
    dispose() {
      running = false; ro.disconnect();
      window.removeEventListener("keydown", onKey); window.removeEventListener("keyup", onKey);
      if (model) dispose3(model);
      renderer.dispose(); renderer.domElement.remove();
    },
  };
}

// ---------- geometry ----------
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

// p: {rings: [[[x, z], ...], ...], base, top}. Rings inside another ring are holes.
function prism(p) {
  const rings = p.rings.filter((r) => r.length >= 3 && Math.abs(area(r)) > 0.01);
  if (!rings.length || p.top - p.base < 0.01) return null;
  const outer = [], holes = new Map();
  rings.sort((a, b) => Math.abs(area(b)) - Math.abs(area(a)));
  for (const r of rings) {
    const host = outer.find((o) => inside(r[0], o) && inside(r[Math.floor(r.length / 2)], o));
    if (host) holes.get(host).push(r); else { outer.push(r); holes.set(r, []); }
  }
  const shapes = outer.map((o) => {
    const s = new THREE.Shape(o.map(([x, z]) => new THREE.Vector2(x, -z)));
    for (const h of holes.get(o)) s.holes.push(new THREE.Path(h.map(([x, z]) => new THREE.Vector2(x, -z))));
    return s;
  });
  const g = new THREE.ExtrudeGeometry(shapes, { depth: p.top - p.base, bevelEnabled: false, curveSegments: 1 });
  g.rotateX(-Math.PI / 2);
  g.translate(0, p.base, 0);
  return g;
}

// p: {a: [x, z], b: [x, z], base, top, thick}
function panel(p) {
  const dx = p.b[0] - p.a[0], dz = p.b[1] - p.a[1];
  const len = Math.hypot(dx, dz);
  const g = new THREE.BoxGeometry(Math.max(len, 0.01), Math.max(p.top - p.base, 0.01), p.thick);
  g.rotateY(-Math.atan2(dz, dx));
  g.translate((p.a[0] + p.b[0]) / 2, (p.base + p.top) / 2, (p.a[1] + p.b[1]) / 2);
  return g;
}
