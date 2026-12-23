// daniclean after dark. Type "zombie" while walking through a model and the building turns into
// a night-time zombie shooter; type it again, or lose, and the plan comes back as it was.
// Everything is made here: the zombies are boxes, the sounds are synthesized, and the physics is
// a grid over the plan plus a little gravity. Units are feet, like the viewer.
import * as THREE from "./vendor/three-bundle.js";

const G = 32;          // gravity, ft/s²
const STEP = 0.6;      // what you step onto without jumping
const ZSTEP = 3.6;     // what a zombie clambers over: sills, counters, low walls, broken windows
const ZR = 0.55;       // zombie radius
const PR = 1.0;        // your radius (keeps the gun out of the walls)
const MAG = 12;
const GLASSY = new Set(["window", "glass"]);
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ctx (from the viewer): scene, camera, renderer, container, walk (pointer lock controls), model,
// ground, desc, bounds, eye, hemi, sun, partAt, exit(), restart()
export function startGame(ctx) {
  const { scene, camera, renderer, walk, model, ground, desc } = ctx;
  const dom = renderer.domElement;
  const S = makeSound(ctx.audio);
  const grid = buildGrid(desc, ctx.bounds);
  refresh(grid);
  const meshes = model.children.filter((o) => o.userData.kind === "mesh");
  const trash = [];  // geometries and materials made here, disposed at the end
  const keep = (x) => { trash.push(x); return x; };

  // ---------- night ----------
  scene.background = new THREE.Color(0x04060b);
  scene.fog = new THREE.FogExp2(0x05070c, 0.016);
  ctx.hemi.color.set(0x34446a); ctx.hemi.groundColor.set(0x0a0a0d); ctx.hemi.intensity = 0.32;
  ctx.sun.color.set(0x7f95d6); ctx.sun.intensity = 0.35;
  renderer.toneMappingExposure = 1;
  camera.fov = 68; camera.updateProjectionMatrix();
  for (const m of meshes) {
    const c = m.material.color, hsl = {};
    c.getHSL(hsl);
    if (GLASSY.has(m.userData.mat)) { c.set(0x5d7c9c); m.material.opacity = 0.3; }
    else c.setHSL(hsl.h, hsl.s * 0.3, Math.min(hsl.l * 0.5, 0.42));
    m.material.roughness = Math.min(1, (m.material.roughness ?? 0.9) + 0.05);
  }
  for (const o of model.children) {
    if (o.userData.kind === "edges") o.visible = false;
    if (o.userData.kind === "lines") { o.material.color.set(0x2c3038); o.material.opacity = 0.6; }
  }
  if (ground) ground.material.color.set(0x2a2d33);

  // a torch on your gun, and the gun
  scene.add(camera);
  const torch = new THREE.SpotLight(0xfff0d8, 22, 170, 0.46, 0.55, 1);
  torch.position.set(0.25, -0.15, 0);
  torch.target.position.set(0, -0.6, -20);
  torch.castShadow = renderer.shadowMap.enabled;
  torch.shadow.mapSize.set(1024, 1024);
  torch.shadow.bias = -0.0006;
  torch.shadow.camera.near = 0.5; torch.shadow.camera.far = 170;
  const flash = new THREE.PointLight(0xffc46b, 0, 30, 1.5);
  flash.position.set(0.3, -0.2, -1.1);
  camera.add(torch, torch.target, flash);
  const gun = makeGun(keep);
  camera.add(gun.g);

  // ---------- you ----------
  const H = (ctx.eye || 5.2) / 0.936, CH = 3.3;  // standing / crouched height
  const me = { x: camera.position.x, z: camera.position.z, feet: 0, vy: 0, ground: true, crouch: 0, hp: 100, inv: 0, bob: 0, shake: 0, vx: 0, vz: 0 };
  me.feet = supportAt(grid, me.x, me.z, PR * 0.7, 0);
  if (blocked(grid, me.x, me.z, me.feet, H)) {
    const spot = openSpot(grid, me.x, me.z);
    if (spot) { me.x = spot[0]; me.z = spot[1]; me.feet = 0; }
  }
  const keys = new Set();
  let ammo = MAG, reloading = 0, cool = 0, spread = 0, kills = 0, heads = 0, time = 0;
  let state = "play", overT = 0, roll = 0;

  // ---------- HUD ----------
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);
  const hud = document.createElement("div");
  hud.className = "zg";
  hud.innerHTML = HUD;
  ctx.container.appendChild(hud);
  const $ = (s) => hud.querySelector(s);
  const ui = { vig: $(".zg-vig"), cross: $(".zg-cross"), kills: $(".zg-kills"), wave: $(".zg-wave"), hpn: $(".zg-hpn"), hp: $(".zg-hp"), fill: $(".zg-fill"),
    mag: $(".zg-mag"), reload: $(".zg-reload"), banner: $(".zg-banner"), big: $(".zg-big"), small: $(".zg-small"), hint: $(".zg-hint"), pause: $(".zg-pause"),
    over: $(".zg-over"), overN: $(".zg-over-n"), overSub: $(".zg-over-sub") };
  $(".zg-again").addEventListener("click", () => ctx.restart());
  $(".zg-out").addEventListener("click", () => ctx.exit());
  let bannerT = 0, vig = 0;
  function banner(big, small = "", secs = 2.6) { ui.big.textContent = big; ui.small.textContent = small; ui.banner.style.opacity = "1"; bannerT = secs; }

  // ---------- input ----------
  const GAME_KEYS = new Set(["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright", "shift", " ", "c", "r"]);
  function key(ev) {
    ev.stopPropagation();  // the page's own shortcuts sleep while you play
    const k = ev.key.toLowerCase();
    if (!GAME_KEYS.has(k) || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    ev.preventDefault();
    if (ev.type === "keyup") { keys.delete(k); return; }
    if (state !== "play") return;
    if (k === " " && !ev.repeat && me.ground) { me.vy = 15; me.ground = false; S.jump(); }
    if (k === "r" && !ev.repeat) reload();
    keys.add(k);
  }
  const onDown = (ev) => { if (ev.button === 0 && walk.isLocked && state === "play") shoot(); };
  dom.addEventListener("mousedown", onDown);
  const onBlur = () => keys.clear();
  window.addEventListener("blur", onBlur);

  // ---------- the grid's view of the world ----------
  let field = new Int32Array(grid.N), fieldT = 0;
  const queue = new Int32Array(grid.N);
  function flow() {  // steps from every open cell to you, for zombies to walk down
    const { nx, nz, pass } = grid;
    field.fill(-1);
    let head = 0, tail = 0;
    const pi = Math.floor((me.x - grid.X0) / grid.c), pj = Math.floor((me.z - grid.Z0) / grid.c);
    for (let dj = -3; dj <= 3; dj++) for (let di = -3; di <= 3; di++) {
      const i = pi + di, j = pj + dj;
      if (i < 0 || j < 0 || i >= nx || j >= nz) continue;
      const k = j * nx + i;
      if (pass[k] && field[k] < 0) { field[k] = 0; queue[tail++] = k; }
    }
    while (head < tail) {
      const k = queue[head++], i = k % nx, j = (k - i) / nx, d = field[k] + 1;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        if (!di && !dj) continue;
        const a = i + di, b = j + dj;
        if (a < 0 || b < 0 || a >= nx || b >= nz) continue;
        const n = b * nx + a;
        if (field[n] >= 0 || !pass[n]) continue;
        if (di && dj && (!pass[j * nx + a] || !pass[b * nx + i])) continue;  // no cutting corners
        field[n] = d; queue[tail++] = n;
      }
    }
  }

  // ---------- zombies ----------
  const Z = makeZombieKit(keep);
  const zombies = [];
  let wave = 0, toSpawn = 0, spawnT = 2.5, interval = 2, cap = 8, breakT = 0, screamT = 0;
  function startWave(n) {
    wave = n; toSpawn = 4 + n * 3; interval = Math.max(0.45, 2.6 - n * 0.25); cap = Math.min(6 + n * 2, 26);
    ui.wave.textContent = `Wave ${n}`;
    banner(n === 1 ? "They're coming" : `Wave ${n}`, n === 1 ? "Shoot them in the head" : `${toSpawn} of them`);
    S.sting();
  }
  function spawnZombie() {
    const { c, nx } = grid, maxSteps = 170 / c;
    const minSteps = Math.min(30, 0.35 * Math.max(ctx.bounds[2] - ctx.bounds[0], ctx.bounds[3] - ctx.bounds[1])) / c;
    let pick = -1, fallback = -1;
    for (let tries = 0; tries < 120 && grid.spots.length; tries++) {
      const k = grid.spots[(Math.random() * grid.spots.length) | 0], f = field[k];
      if (f < 0 || f > maxSteps) continue;
      if (f < minSteps) { if (fallback < 0 && f > 10 / c) fallback = k; continue; }
      const x = grid.X0 + (k % nx + 0.5) * c, z = grid.Z0 + (Math.floor(k / nx) + 0.5) * c;
      pick = k;
      if (!los(grid, x, z, me.x, me.z)) break;  // out of sight is best
    }
    if (pick < 0) pick = fallback;
    if (pick < 0) return false;
    const x = grid.X0 + (pick % nx + 0.5) * c, z = grid.Z0 + (Math.floor(pick / nx) + 0.5) * c;
    const runner = Math.random() < Math.min(0.08 * wave, 0.4);
    const zb = Z.make(runner);
    zb.x = x; zb.z = z; zb.y = -6; zb.hp = 100;
    zb.speed = runner ? rand(10, 12.5) : rand(4, 6.5) + wave * 0.3;
    zb.runner = runner; zb.state = "rise"; zb.t = 0; zb.cd = 0.6; zb.phase = Math.random() * 6; zb.dir = [0, 1];
    zb.groanIn = rand(0.5, 3); zb.screamed = false; zb.stagger = 0; zb.attackT = 0; zb.hitDue = -1;
    zb.pitch = runner ? rand(1.15, 1.35) : rand(0.8, 1.15);
    zb.g.position.set(x, -6, z);
    zb.g.rotation.y = Math.atan2(me.x - x, me.z - z);
    scene.add(zb.g);
    zb.voice = S.voice(x, 1, z);
    S.rise(zb.voice, zb.pitch);
    for (let i = 0; i < 10; i++) debris(new THREE.Vector3(x + rand(-0.8, 0.8), 0.05, z + rand(-0.8, 0.8)), new THREE.Vector3(rand(-2, 2), rand(3, 8), rand(-2, 2)), Z.dirt, rand(0.08, 0.2));
    zombies.push(zb);
    return true;
  }
  function zMove(zb, dx, dz) {  // slide along walls
    if (!zBlocked(grid, zb.x + dx, zb.z)) zb.x += dx;
    if (!zBlocked(grid, zb.x, zb.z + dz)) zb.z += dz;
  }
  function updateZombie(zb, dt, i) {
    zb.t += dt;
    const g = zb.g;
    if (zb.state === "dead") {
      if (zb.fall < Math.PI / 2 || Math.abs(zb.fallW) > 0.2) {
        zb.fallW += (3 * G / (2 * 5.7)) * Math.sin(zb.fall + 0.15) * dt;
        zb.fall += zb.fallW * dt;
        if (zb.fall >= Math.PI / 2) { zb.fall = Math.PI / 2; zb.fallW *= -0.25; if (!zb.landed) { zb.landed = true; S.thud(zb.voice, 0.5); } }
      }
      g.rotation.x = -zb.fall;
      if (zb.t > 5) g.position.y -= dt * 0.7;
      if (zb.t > 7.5) { removeZombie(i); }
      return;
    }
    if (zb.state === "rise") {
      zb.y = Math.min(0, zb.y + dt * 4);
      g.position.y = zb.y;
      Z.pose(zb, dt, 0.4, true);
      if (zb.y >= 0) zb.state = "walk";
      return;
    }
    const dx = me.x - zb.x, dz = me.z - zb.z, d = Math.hypot(dx, dz);
    const sees = d < 45 && los(grid, zb.x, zb.z, me.x, me.z);
    if (sees && !zb.screamed && screamT <= 0 && state === "play") { zb.screamed = true; screamT = 0.8; S.scream(zb.voice, zb.pitch); }
    let wx = dx / (d || 1), wz = dz / (d || 1);
    if (!sees) {  // walk down the flow field
      const { nx, c } = grid, i0 = Math.floor((zb.x - grid.X0) / c), j0 = Math.floor((zb.z - grid.Z0) / c), k = j0 * nx + i0;
      let best = field[k] >= 0 ? field[k] : 1e9, bx = 0, bz = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const a = i0 + di, b = j0 + dj;
        if ((!di && !dj) || a < 0 || b < 0 || a >= nx || b >= grid.nz) continue;
        const f = field[b * nx + a];
        if (f >= 0 && f < best) { best = f; bx = di; bz = dj; }
      }
      if (bx || bz) {
        const tx = grid.X0 + (i0 + bx + 0.5) * c - zb.x, tz = grid.Z0 + (j0 + bz + 0.5) * c - zb.z, l = Math.hypot(tx, tz) || 1;
        wx = tx / l; wz = tz / l;
      }
    }
    const turn = Math.min(1, dt * (zb.runner ? 8 : 5));
    zb.dir[0] += (wx - zb.dir[0]) * turn; zb.dir[1] += (wz - zb.dir[1]) * turn;
    const dl = Math.hypot(zb.dir[0], zb.dir[1]) || 1;
    zb.dir[0] /= dl; zb.dir[1] /= dl;
    // clamber over what's low, at the pace of someone climbing
    const k = cellOf(grid, zb.x, zb.z), climb = k >= 0 ? grid.climb[k] : 0;
    zb.y += ((climb || 0) - zb.y) * Math.min(1, dt * 6);
    g.position.y = zb.y;
    const reach = d < 2.4 && Math.abs(me.feet - zb.y) < 3.2;
    let moving = false;
    if (zb.stagger > 0) zb.stagger -= dt;
    else if (!reach || state !== "play") {
      const v = zb.speed * (climb > STEP ? 0.45 : 1) * (state === "play" ? 1 : 0.3) * dt;
      if (d > 1.9) { zMove(zb, zb.dir[0] * v, zb.dir[1] * v); moving = true; }
    }
    // keep out of each other
    for (let j = i + 1; j < zombies.length; j++) {
      const o = zombies[j];
      if (o.state !== "walk") continue;
      const ox = o.x - zb.x, oz = o.z - zb.z, od = Math.hypot(ox, oz);
      if (od > 0.01 && od < 1.4) { const p = (1.4 - od) * 0.5 / od; zMove(zb, -ox * p, -oz * p); zMove(o, ox * p, oz * p); }
    }
    {  // and out of you: the crowd behind can't shove one into your face
      const px = zb.x - me.x, pz = zb.z - me.z, pd = Math.hypot(px, pz);
      if (pd < 1.5 && pd > 0.001) zMove(zb, px / pd * (1.5 - pd), pz / pd * (1.5 - pd));
    }
    const face = Math.atan2(reach ? dx : zb.dir[0], reach ? dz : zb.dir[1]);
    let dy = face - g.rotation.y;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    g.rotation.y += dy * Math.min(1, dt * 8);
    g.position.x = zb.x; g.position.z = zb.z;
    // attack
    zb.cd -= dt;
    if (reach && state === "play" && zb.cd <= 0 && zb.stagger <= 0) { zb.cd = rand(1.0, 1.35); zb.attackT = 0.45; zb.hitDue = 0.22; S.swipe(zb.voice); }
    if (zb.hitDue > 0) { zb.hitDue -= dt; if (zb.hitDue <= 0 && d < 2.9 && state === "play") hurt(rand(9, 15)); }
    if (zb.attackT > 0) zb.attackT -= dt;
    const before = Math.sin(zb.phase);
    Z.pose(zb, dt, moving ? zb.speed : 0, false);
    if (moving && d < 35 && i < 6 && Math.sign(before) !== Math.sign(Math.sin(zb.phase))) S.step(zb.voice);
    // voice
    zb.groanIn -= dt;
    if (zb.groanIn <= 0) { zb.groanIn = rand(2.5, 6); if (d < 90) S.groan(zb.voice, zb.pitch); }
    S.at(zb.voice, zb.x, zb.y + 5, zb.z);
  }
  function removeZombie(i) {
    const zb = zombies[i];
    scene.remove(zb.g);
    S.drop(zb.voice);
    zombies.splice(i, 1);
  }
  function hitZombie(zb, part, point, dir) {
    if (zb.state === "dead") return;
    zb.hp -= part === "head" ? 100 : part === "body" ? 45 : 30;
    S.flesh(zb.voice);
    blood(point, dir, part === "head" ? 16 : 8);
    zb.stagger = 0.22;
    if (zb.state === "walk") zMove(zb, dir.x * 0.35, dir.z * 0.35);
    if (zb.hp > 0) { S.pain(zb.voice, zb.pitch); return; }
    zb.state = "dead"; zb.t = 0; zb.fall = 0.05; zb.fallW = 0.6; zb.landed = false;
    kills++;
    if (part === "head") { heads++; zb.head.visible = false; blood(point, dir, 26, 1.6); }
    S.die(zb.voice, zb.pitch);
    ui.kills.textContent = String(kills);
  }

  // ---------- the gun ----------
  const ray = new THREE.Raycaster();
  const v1 = new THREE.Vector3(), v2 = new THREE.Vector3();
  function reload() {
    if (reloading > 0 || ammo === MAG) return;
    reloading = 1.25;
    S.reload();
  }
  function shoot() {
    if (reloading > 0 || cool > 0) return;
    if (ammo <= 0) { S.dry(); reload(); return; }
    ammo--; cool = 0.14;
    gun.kick = 1; spread = Math.min(spread + 0.012, 0.05);
    S.shot();
    flash.intensity = 40; gun.flash.visible = true; gun.flash.material.rotation = Math.random() * 6;
    scene.updateMatrixWorld();
    const dir = camera.getWorldDirection(new THREE.Vector3());
    const s = shotSpread();
    dir.x += rand(-s, s); dir.y += rand(-s, s); dir.z += rand(-s, s);
    dir.normalize();
    ray.set(camera.getWorldPosition(v1), dir);
    ray.far = 800;
    const targets = [];
    for (const zb of zombies) if (zb.state !== "dead") for (const m of zb.parts) targets.push(m);
    for (const m of meshes) targets.push(m);
    if (ground) targets.push(ground);
    let end = v2.copy(v1).addScaledVector(dir, 300);
    for (const h of ray.intersectObjects(targets, false)) {
      const o = h.object;
      if (o.userData.zombie) { hitZombie(o.userData.zombie, o.userData.part, h.point, dir); end = h.point; break; }
      if (o === ground) { dust(h.point, new THREE.Vector3(0, 1, 0), 0x3a3a3a); hole(h.point, new THREE.Vector3(0, 1, 0)); end = h.point; S.impact(h.point); break; }
      const el = ctx.partAt(o.userData.parts, h.faceIndex), mat = o.userData.mat;
      if (GLASSY.has(mat) && el != null) { shatter(el, dir); continue; }  // the bullet carries on through
      if (mat === "door" && el != null) { hitDoor(el, h, dir); end = h.point; break; }
      wallHit(h, o, dir); end = h.point; break;
    }
    tracer(gun.muzzle.getWorldPosition(new THREE.Vector3()), end.clone());
    if (ammo === 0) setTimeout(() => { if (state === "play") reload(); }, 250);
  }
  function shotSpread() {
    const moving = Math.hypot(me.vx, me.vz) > 1;
    return (0.004 + (moving ? 0.01 : 0) + (me.ground ? 0 : 0.03) + spread) * (me.crouch > 0.5 ? 0.6 : 1);
  }

  // ---------- breaking things ----------
  const broken = new Set();
  function collapse(el, test) {  // take an element's triangles out of the merged meshes; -> their corners
    const tris = [];
    for (const m of meshes) {
      if (!test(m.userData.mat)) continue;
      const arr = m.geometry.attributes.position.array;
      let hit = false;
      for (const p of m.userData.parts) {
        if (p.el !== el) continue;
        for (let t = p.start * 9; t < (p.start + p.count) * 9; t += 9) tris.push(arr.slice(t, t + 9));
        arr.fill(0, p.start * 9, (p.start + p.count) * 9);
        hit = true;
      }
      if (hit) m.geometry.attributes.position.needsUpdate = true;
    }
    return tris;
  }
  function unblock(el, test) {
    for (const b of grid.blockers) if (b.el === el && test(b.mat)) b.alive = false;
    refresh(grid);
    fieldT = 0;
  }
  function shatter(el, dir) {
    if (broken.has("g" + el)) return;
    broken.add("g" + el);
    const tris = collapse(el, (m) => GLASSY.has(m));
    unblock(el, (m) => GLASSY.has(m));
    let area = 0;
    const areas = tris.map((t) => { const a = triArea(t); area += a; return a; });
    if (!area) return;
    const n = clamp(Math.round(area * 1.2), 24, 80);
    const c = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      let r = Math.random() * area, k = 0;
      while (k < areas.length - 1 && r > areas[k]) r -= areas[k++];
      const t = tris[k], u = Math.random(), w = Math.random() * (1 - u);
      c.set(t[0] + (t[3] - t[0]) * u + (t[6] - t[0]) * w, t[1] + (t[4] - t[1]) * u + (t[7] - t[1]) * w, t[2] + (t[5] - t[2]) * u + (t[8] - t[2]) * w);
      const v = dir.clone().multiplyScalar(rand(3, 12)).add(new THREE.Vector3(rand(-2.5, 2.5), rand(-1, 3), rand(-2.5, 2.5)));
      piece(new THREE.Mesh(Z.shard, Z.glass), c, v, rand(0.15, 0.6), rand(8, 14), "glass");
    }
    S.glass(c);
  }
  const doorHp = new Map(), doors = [];
  function hitDoor(el, h, dir) {
    splinters(h.point, faceNormal(h, dir));
    hole(h.point, faceNormal(h, dir));
    const hp = (doorHp.get(el) ?? 3) - 1;
    doorHp.set(el, hp);
    S.crack(h.point);
    if (hp > 0 || broken.has("d" + el)) return;
    broken.add("d" + el);
    const src = meshes.find((m) => m.userData.mat === "door" && m.userData.parts.some((p) => p.el === el));
    collapse(el, (m) => m === "door");
    unblock(el, (m) => m === "door");
    const mat = src ? src.material.clone() : keep(new THREE.MeshStandardMaterial({ color: 0x4a3a2a }));
    trash.push(mat);
    for (const p of desc.panels) {
      if (p.el !== el || p.mat !== "door") continue;
      const dx = p.b[0] - p.a[0], dz = p.b[1] - p.a[1], len = Math.hypot(dx, dz), h2 = p.top - p.base;
      const pivot = new THREE.Group();
      pivot.position.set((p.a[0] + p.b[0]) / 2, p.base, (p.a[1] + p.b[1]) / 2);
      pivot.rotation.order = "YXZ";
      pivot.rotation.y = -Math.atan2(dz, dx);
      const box = new THREE.Mesh(keep(new THREE.BoxGeometry(len, h2, p.thick)), mat);
      box.position.y = h2 / 2;
      box.castShadow = box.receiveShadow = true;
      pivot.add(box);
      scene.add(pivot);
      const side = Math.sign(dir.x * Math.sin(pivot.rotation.y) + dir.z * Math.cos(pivot.rotation.y)) || 1;
      doors.push({ pivot, side, a: 0.04, w: 0.8, h: h2, landed: false });
      splinters(new THREE.Vector3(pivot.position.x, h2 * 0.5, pivot.position.z), dir.clone().negate(), 14);
    }
  }
  function wallHit(h, o, dir) {
    const n = faceNormal(h, dir);
    hole(h.point, n);
    dust(h.point, n, 0x8d8a84);
    const col = o.material.color.clone().multiplyScalar(0.9);
    const mat = Z.chip(col);
    for (let i = 0; i < 7; i++) {
      const v = n.clone().multiplyScalar(rand(3, 9)).add(new THREE.Vector3(rand(-3, 3), rand(0, 5), rand(-3, 3)));
      piece(new THREE.Mesh(Z.cube, mat), h.point.clone().addScaledVector(n, 0.05), v, rand(0.05, 0.16), rand(3, 5), "chip");
    }
    S.impact(h.point);
  }
  function splinters(at, n, count = 6) {
    for (let i = 0; i < count; i++) {
      const v = n.clone().multiplyScalar(rand(2, 7)).add(new THREE.Vector3(rand(-3, 3), rand(0, 5), rand(-3, 3)));
      const m = new THREE.Mesh(Z.cube, Z.wood);
      m.scale.set(rand(0.03, 0.06), rand(0.03, 0.06), rand(0.2, 0.5));
      piece(m, at.clone(), v, 1, rand(4, 7), "chip", true);
    }
  }
  function faceNormal(h, dir) {
    const n = h.face ? h.face.normal.clone() : new THREE.Vector3(0, 1, 0);
    if (n.dot(dir) > 0) n.negate();
    return n;
  }

  // ---------- bits flying about ----------
  const bits = [], marks = [], puffs = [];
  function piece(mesh, pos, v, size, life, kind, sized = false) {
    mesh.position.copy(pos);
    if (!sized) mesh.scale.setScalar(size);
    mesh.rotation.set(rand(0, 6), rand(0, 6), rand(0, 6));
    mesh.castShadow = kind !== "blood";
    scene.add(mesh);
    bits.push({ m: mesh, v, w: new THREE.Vector3(rand(-12, 12), rand(-12, 12), rand(-12, 12)), life, full: life, kind, s: mesh.scale.clone(), r: Math.max(0.02, size * 0.3) });
    while (bits.length > 600) dropBit(0);
  }
  function dropBit(i) { scene.remove(bits[i].m); bits.splice(i, 1); }
  function debris(pos, v, mat, size) { piece(new THREE.Mesh(Z.cube, mat), pos, v, size, rand(1.5, 3), "chip"); }
  function blood(at, dir, n, force = 1) {
    for (let i = 0; i < n; i++) {
      const v = dir.clone().multiplyScalar(rand(1, 6) * force).add(new THREE.Vector3(rand(-3, 3), rand(0, 5), rand(-3, 3)).multiplyScalar(force));
      piece(new THREE.Mesh(Z.drop, Z.blood), at.clone(), v, rand(0.04, 0.1), 3, "blood");
    }
  }
  function mark(m) { scene.add(m); marks.push(m); while (marks.length > 220) scene.remove(marks.shift()); }
  function hole(at, n) {
    const m = new THREE.Mesh(Z.disc, Z.hole);
    m.position.copy(at).addScaledVector(n, 0.02);
    m.lookAt(v1.copy(m.position).add(n));
    m.scale.setScalar(rand(0.05, 0.08));
    mark(m);
  }
  function splat(x, y, z) {
    const m = new THREE.Mesh(Z.disc, Z.splat);
    m.position.set(x, y + 0.012 + Math.random() * 0.004, z);
    m.rotation.x = -Math.PI / 2;
    m.scale.setScalar(rand(0.15, 0.55));
    mark(m);
  }
  function dust(at, n, color) {
    for (let i = 0; i < 3; i++) {
      const sp = new THREE.Sprite(Z.puff(color));
      sp.position.copy(at).addScaledVector(n, 0.15);
      sp.scale.setScalar(0.3);
      scene.add(sp);
      puffs.push({ sp, v: n.clone().multiplyScalar(rand(0.8, 2)).add(new THREE.Vector3(rand(-0.5, 0.5), rand(0, 0.8), rand(-0.5, 0.5))), life: 0.9, full: 0.9 });
    }
  }
  function tracer(a, b) {
    const g = new THREE.BufferGeometry().setFromPoints([a, b]);
    const l = new THREE.Line(g, Z.tracer.clone());
    scene.add(l);
    puffs.push({ line: l, life: 0.06, full: 0.06 });
  }
  function updateBits(dt) {
    for (let i = bits.length - 1; i >= 0; i--) {
      const b = bits[i], m = b.m;
      b.life -= dt;
      if (b.life <= 0) { dropBit(i); continue; }
      if (!b.rest) {
        b.v.y -= G * dt;
        m.position.addScaledVector(b.v, dt);
        m.rotation.x += b.w.x * dt; m.rotation.y += b.w.y * dt; m.rotation.z += b.w.z * dt;
        const floor = supportAt(grid, m.position.x, m.position.z, 0.01, m.position.y + 0.3);
        if (m.position.y < floor + b.r) {
          if (b.kind === "blood") { splat(m.position.x, floor, m.position.z); dropBit(i); continue; }
          m.position.y = floor + b.r;
          b.v.y *= -0.3; b.v.x *= 0.55; b.v.z *= 0.55; b.w.multiplyScalar(0.5);
          if (b.kind === "glass" && Math.abs(b.v.y) > 2 && Math.random() < 0.15) S.tink(m.position);
          if (Math.abs(b.v.y) < 0.6 && Math.hypot(b.v.x, b.v.z) < 0.4) { b.rest = true; if (b.kind === "glass") m.rotation.set(-Math.PI / 2 + rand(-0.1, 0.1), 0, rand(0, 6)); }
        }
      }
      if (b.life < 0.8) m.scale.copy(b.s).multiplyScalar(b.life / 0.8);
    }
    for (let i = puffs.length - 1; i >= 0; i--) {
      const p = puffs[i];
      p.life -= dt;
      const k = Math.max(0, p.life / p.full);
      if (p.sp) { p.sp.position.addScaledVector(p.v, dt); p.sp.scale.setScalar(0.3 + (1 - k) * 1.2); p.sp.material.opacity = 0.45 * k; }
      if (p.line) p.line.material.opacity = 0.8 * k;
      if (p.life <= 0) {
        if (p.sp) { scene.remove(p.sp); p.sp.material.dispose(); }
        if (p.line) { scene.remove(p.line); p.line.geometry.dispose(); p.line.material.dispose(); }
        puffs.splice(i, 1);
      }
    }
    for (const d of doors) {  // a shot-out door topples over
      if (d.landed && Math.abs(d.w) < 0.3) continue;
      d.w += (3 * G / (2 * d.h)) * Math.sin(Math.abs(d.a) + 0.05) * dt;
      d.a += d.w * dt;
      if (d.a >= Math.PI / 2) {
        d.a = Math.PI / 2; d.w *= -0.3;
        if (!d.landed) { d.landed = true; S.thud(null, 1, d.pivot.position); splinters(d.pivot.position.clone().setY(0.2), new THREE.Vector3(0, 1, 0), 8); }
      }
      d.pivot.rotation.x = d.side * d.a;
    }
  }

  // ---------- you, moving and getting hurt ----------
  function hurt(dmg) {
    if (me.inv > 0 || state !== "play") return;
    me.hp = Math.max(0, me.hp - dmg);
    me.inv = 0.3; vig = 1; me.shake = 0.35;
    S.hurt();
    if (me.hp <= 0) gameOver();
  }
  function gameOver() {
    state = "over"; overT = 0;
    S.over();
    keys.clear();
    setTimeout(() => { try { walk.unlock(); } catch { /* fine */ } }, 50);
  }
  function movePlayer(dt) {
    const f = (keys.has("w") || keys.has("arrowup") ? 1 : 0) - (keys.has("s") || keys.has("arrowdown") ? 1 : 0);
    const r = (keys.has("d") || keys.has("arrowright") ? 1 : 0) - (keys.has("a") || keys.has("arrowleft") ? 1 : 0);
    const crouching = keys.has("c");
    me.crouch += ((crouching ? 1 : 0) - me.crouch) * Math.min(1, dt * 10);
    if (!crouching && me.crouch < 0.99 && blocked(grid, me.x, me.z, me.feet, H) && !blocked(grid, me.x, me.z, me.feet, CH)) me.crouch = 1;  // no room to stand
    const h = H + (CH - H) * me.crouch;
    const speed = me.crouch > 0.5 ? 5 : keys.has("shift") ? 16 : 10;
    const fw = camera.getWorldDirection(v1).setY(0);
    if (fw.lengthSq() < 1e-6) fw.set(0, 0, -1);
    fw.normalize();
    const sx = -fw.z, sz = fw.x;  // right
    let tx = fw.x * f + sx * r, tz = fw.z * f + sz * r;
    const tl = Math.hypot(tx, tz);
    if (tl) { tx = tx / tl * speed; tz = tz / tl * speed; }
    const acc = Math.min(1, dt * (me.ground ? 12 : 3));
    me.vx += (tx - me.vx) * acc; me.vz += (tz - me.vz) * acc;
    const nx = me.x + me.vx * dt, nz = me.z + me.vz * dt;
    if (!blocked(grid, nx, me.z, me.feet, h)) me.x = nx; else me.vx = 0;
    if (!blocked(grid, me.x, nz, me.feet, h)) me.z = nz; else me.vz = 0;
    const floor = supportAt(grid, me.x, me.z, PR * 0.7, me.feet);
    me.vy -= G * dt;
    me.feet += me.vy * dt;
    if (me.feet <= floor) {
      if (!me.ground && me.vy < -8) S.land();
      me.feet = floor; me.vy = 0; me.ground = true;
    } else if (me.feet > floor + 0.05) me.ground = false;
    if (me.ground && tl) me.bob += dt * speed * 0.9;
    const bob = me.ground ? Math.sin(me.bob) * 0.07 * Math.min(1, Math.hypot(me.vx, me.vz) / 8) : 0;
    camera.position.set(me.x, me.feet + h * 0.936 + bob, me.z);
    if (me.shake > 0) {
      camera.position.x += rand(-1, 1) * me.shake * 0.4; camera.position.y += rand(-1, 1) * me.shake * 0.3; camera.position.z += rand(-1, 1) * me.shake * 0.4;
      me.shake = Math.max(0, me.shake - dt * 1.4);
    }
    // the gun: sways as you walk, kicks when it fires, dips to reload
    gun.kick = Math.max(0, gun.kick - dt * 9);
    const dip = reloading > 0 ? Math.sin(Math.min(1, (1.25 - reloading) / 1.25) * Math.PI) : 0;
    gun.g.position.set(0.3 + Math.cos(me.bob * 0.5) * 0.015, -0.28 + Math.abs(Math.sin(me.bob * 0.5)) * 0.015 - dip * 0.25, -0.5 + gun.kick * 0.09);
    gun.g.rotation.set(gun.kick * 0.25 - dip * 0.9, 0, dip * 0.4);
  }

  // ---------- each frame ----------
  let lightningT = rand(18, 30), strike = 0, beatT = 0;
  function update(dt) {
    time += dt;
    S.listen(camera);
    const paused = state === "play" && !walk.isLocked;
    ui.pause.hidden = !paused;
    if (paused) return;
    if (state === "play") {
      movePlayer(dt);
      me.inv -= dt; cool -= dt; spread = Math.max(0, spread - dt * 0.08);
      if (reloading > 0) { reloading -= dt; if (reloading <= 0) { reloading = 0; ammo = MAG; } }
      // waves
      if (wave === 0) { spawnT -= dt; if (spawnT <= 0) { startWave(1); spawnT = 0.5; } }
      else if (breakT > 0) { breakT -= dt; if (breakT <= 0) startWave(wave + 1); }
      else {
        spawnT -= dt;
        const alive = zombies.filter((z) => z.state !== "dead").length;
        if (toSpawn > 0 && spawnT <= 0 && alive < cap) { if (spawnZombie()) toSpawn--; spawnT = interval * rand(0.6, 1.3); }
        if (!toSpawn && !alive) { breakT = 5; me.hp = Math.min(100, me.hp + 25); banner(`Wave ${wave} cleared`, "+25 health"); S.cleared(); }
      }
      // heartbeat when it's going badly
      if (me.hp < 35) { beatT -= dt; if (beatT <= 0) { beatT = 0.55 + me.hp / 60; S.heart(); } }
    } else {
      overT += dt;
      if (roll < 0.55) { const s = Math.min(dt * 0.9, 0.55 - roll); roll += s; camera.rotateZ(s); }
      camera.position.y += (0.9 - camera.position.y) * Math.min(1, dt * 2.5);
      if (overT > 1.4 && ui.over.hidden) {
        ui.overN.textContent = `${kills} zombie${kills === 1 ? "" : "s"} shot`;
        const mm = Math.floor(time / 60), ss = String(Math.floor(time % 60)).padStart(2, "0");
        ui.overSub.textContent = `Wave ${Math.max(wave, 1)} · ${heads} headshot${heads === 1 ? "" : "s"} · ${mm}:${ss} survived`;
        ui.over.hidden = false;
        requestAnimationFrame(() => { ui.over.style.opacity = "1"; });
      }
    }
    fieldT -= dt;
    if (fieldT <= 0) { flow(); fieldT = 0.3; }
    screamT -= dt;
    for (let i = zombies.length - 1; i >= 0; i--) if (zombies[i]) updateZombie(zombies[i], dt, i);
    updateBits(dt);
    // lightning now and then, thunder after
    lightningT -= dt;
    if (lightningT <= 0) { lightningT = rand(20, 40); strike = 0.45; setTimeout(() => S.thunder(), rand(600, 1800)); }
    if (strike > 0) { strike -= dt; ctx.hemi.intensity = (strike > 0.38 || (strike < 0.3 && strike > 0.24)) ? 3.2 : 0.32; } else ctx.hemi.intensity = 0.32;
    flash.intensity = Math.max(0, flash.intensity - dt * 900);
    if (flash.intensity < 1) gun.flash.visible = false;
    // HUD
    vig = Math.max(0, vig - dt * 1.6);
    ui.vig.style.opacity = String(Math.max(vig, me.hp < 35 ? 0.25 + 0.15 * Math.sin(time * 6) : 0));
    ui.hpn.textContent = String(Math.ceil(me.hp));
    ui.fill.style.width = `${me.hp}%`;
    ui.hp.classList.toggle("low", me.hp < 35);
    ui.mag.textContent = String(ammo);
    ui.reload.hidden = !(reloading > 0);
    ui.cross.style.setProperty("--gap", `${Math.round(5 + shotSpread() * 500)}px`);
    if (bannerT > 0) { bannerT -= dt; if (bannerT <= 0) ui.banner.style.opacity = "0"; }
    if (time > 14) ui.hint.style.opacity = "0";
  }
  setTimeout(() => S.start(), 0);
  banner("Night falls", "Type zombie again to leave", 2.2);

  function dispose() {
    dom.removeEventListener("mousedown", onDown);
    window.removeEventListener("blur", onBlur);
    for (const zb of zombies) { scene.remove(zb.g); S.drop(zb.voice); }
    for (const b of bits) scene.remove(b.m);
    for (const m of marks) scene.remove(m);
    for (const p of puffs) { if (p.sp) scene.remove(p.sp); if (p.line) scene.remove(p.line); }
    for (const d of doors) scene.remove(d.pivot);
    camera.remove(torch, torch.target, flash, gun.g);
    scene.remove(camera);
    torch.dispose(); flash.dispose();
    for (const x of trash) x.dispose && x.dispose();
    Z.dispose();
    hud.remove(); style.remove();
    S.close();
  }
  // test hooks: what a script needs to play without a mouse
  const debug = { me, zombies, grid, walk, get state() { return state; }, get kills() { return kills; }, shoot, hurt, spawnZombie, startWave, aim(x, y, z) { camera.lookAt(x, y, z); } };
  return { update, key, dispose, debug };
}

// ---------- the grid: what's solid at body height, per cell ----------
function buildGrid(desc, bounds) {
  const pad = 0.6;
  const X0 = bounds[0] - pad, Z0 = bounds[1] - pad;
  const W = bounds[2] - bounds[0] + 2 * pad, D = bounds[3] - bounds[1] + 2 * pad;
  let c = 0.5;
  while ((W / c) * (D / c) > 260000) c *= 1.2;
  const nx = Math.max(1, Math.ceil(W / c)), nz = Math.max(1, Math.ceil(D / c)), N = nx * nz;
  const cells = new Array(N), blockers = [];
  const put = (k, b) => { const L = cells[k] || (cells[k] = []); if (L[L.length - 1] !== b) L.push(b); };
  const mark = (x, z, b) => { const i = Math.floor((x - X0) / c), j = Math.floor((z - Z0) / c); if (i >= 0 && j >= 0 && i < nx && j < nz) put(j * nx + i, b); };
  const line = (a, e, b) => { const n = Math.ceil(Math.hypot(e[0] - a[0], e[1] - a[1]) / (c * 0.5)) + 1; for (let k = 0; k <= n; k++) mark(a[0] + (e[0] - a[0]) * k / n, a[1] + (e[1] - a[1]) * k / n, b); };
  const counts = (p) => p.base < 6.5 && p.top > 0.4;
  for (const p of desc.prisms) {
    if (!counts(p)) continue;
    const rings = p.rings.filter((r) => r.length >= 3);
    if (!rings.length) continue;
    const b = blockers.push({ base: p.base, top: p.top, el: p.el, mat: p.mat, alive: true }) - 1;
    let zmin = Infinity, zmax = -Infinity;
    for (const r of rings) for (const q of r) { zmin = Math.min(zmin, q[1]); zmax = Math.max(zmax, q[1]); }
    const j0 = Math.max(0, Math.floor((zmin - Z0) / c)), j1 = Math.min(nz - 1, Math.floor((zmax - Z0) / c));
    for (let j = j0; j <= j1; j++) {
      const zc = Z0 + (j + 0.5) * c, xs = [];
      for (const r of rings) for (let a = 0, e = r.length - 1; a < r.length; e = a++) {
        const [xa, za] = r[a], [xb, zb] = r[e];
        if ((za > zc) !== (zb > zc)) xs.push(xa + (zc - za) * (xb - xa) / (zb - za));
      }
      xs.sort((u, v) => u - v);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const i0 = Math.max(0, Math.floor((xs[k] - X0) / c)), i1 = Math.min(nx - 1, Math.floor((xs[k + 1] - X0) / c));
        for (let i = i0; i <= i1; i++) put(j * nx + i, b);
      }
    }
    for (const r of rings) for (let a = 0, e = r.length - 1; a < r.length; e = a++) line(r[e], r[a], b);
  }
  for (const p of desc.panels) {
    if (!counts(p)) continue;
    const b = blockers.push({ base: p.base, top: p.top, el: p.el, mat: p.mat, alive: true }) - 1;
    line(p.a, p.b, b);
  }
  // spots a zombie may rise from: on the floor, inside the drawing
  const spots = [];
  return { X0, Z0, c, nx, nz, N, cells, blockers, spots, solid: new Uint8Array(N), climb: new Float32Array(N), clear: new Float32Array(N), pass: new Uint8Array(N), bounds };
}
function refresh(g) {
  const { N, nx, nz, c, cells, blockers, solid, climb, clear, pass } = g;
  for (let k = 0; k < N; k++) {
    const L = cells[k];
    let s = 0, cl = 0;
    if (L) for (const b of L) {
      const B = blockers[b];
      if (!B.alive) continue;
      if (B.top > ZSTEP && B.base < 5.5) s = 1;
      else if (B.top > STEP && B.base < 1 && B.top <= ZSTEP) cl = Math.max(cl, B.top);
    }
    solid[k] = s; climb[k] = cl;
  }
  // distance to the nearest solid cell, so zombies keep off the walls
  const BIG = 1e9, d2 = c * Math.SQRT2;
  for (let k = 0; k < N; k++) clear[k] = solid[k] ? 0 : BIG;
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i; let v = clear[k];
    if (!v) continue;
    if (i > 0) v = Math.min(v, clear[k - 1] + c);
    if (j > 0) { v = Math.min(v, clear[k - nx] + c); if (i > 0) v = Math.min(v, clear[k - nx - 1] + d2); if (i < nx - 1) v = Math.min(v, clear[k - nx + 1] + d2); }
    clear[k] = v;
  }
  for (let j = nz - 1; j >= 0; j--) for (let i = nx - 1; i >= 0; i--) {
    const k = j * nx + i; let v = clear[k];
    if (!v) continue;
    if (i < nx - 1) v = Math.min(v, clear[k + 1] + c);
    if (j < nz - 1) { v = Math.min(v, clear[k + nx] + c); if (i < nx - 1) v = Math.min(v, clear[k + nx + 1] + d2); if (i > 0) v = Math.min(v, clear[k + nx - 1] + d2); }
    clear[k] = v;
  }
  g.spots.length = 0;
  const [bx0, bz0, bx1, bz1] = g.bounds;
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i;
    pass[k] = !solid[k] && clear[k] > ZR ? 1 : 0;
    if (!pass[k] || clear[k] < 1.2 || climb[k]) continue;
    const x = g.X0 + (i + 0.5) * c, z = g.Z0 + (j + 0.5) * c;
    if (x > bx0 && x < bx1 && z > bz0 && z < bz1) g.spots.push(k);
  }
}
function cellOf(g, x, z) {
  const i = Math.floor((x - g.X0) / g.c), j = Math.floor((z - g.Z0) / g.c);
  return i < 0 || j < 0 || i >= g.nx || j >= g.nz ? -1 : j * g.nx + i;
}
// would you, standing at (x, z) with your feet at `feet`, overlap something? (off the grid counts)
function blocked(g, x, z, feet, h) {
  const { c, nx, nz, X0, Z0, cells, blockers } = g;
  const i0 = Math.floor((x - PR - X0) / c), i1 = Math.floor((x + PR - X0) / c), j0 = Math.floor((z - PR - Z0) / c), j1 = Math.floor((z + PR - Z0) / c);
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    if (i < 0 || j < 0 || i >= nx || j >= nz) return true;
    const L = cells[j * nx + i];
    if (!L) continue;
    const cx = clamp(x, X0 + i * c, X0 + (i + 1) * c), cz = clamp(z, Z0 + j * c, Z0 + (j + 1) * c);
    if (Math.hypot(cx - x, cz - z) > PR) continue;
    for (const b of L) { const B = blockers[b]; if (B.alive && B.base < feet + h && B.top > feet + STEP) return true; }
  }
  return false;
}
// the highest thing under (x, z) you could be standing on, given feet at `feet`
function supportAt(g, x, z, r, feet) {
  const { c, nx, nz, X0, Z0, cells, blockers } = g;
  let top = 0;
  const i0 = Math.floor((x - r - X0) / c), i1 = Math.floor((x + r - X0) / c), j0 = Math.floor((z - r - Z0) / c), j1 = Math.floor((z + r - Z0) / c);
  for (let j = Math.max(0, j0); j <= Math.min(nz - 1, j1); j++) for (let i = Math.max(0, i0); i <= Math.min(nx - 1, i1); i++) {
    const L = cells[j * nx + i];
    if (L) for (const b of L) { const B = blockers[b]; if (B.alive && B.base < 1 && B.top <= feet + STEP && B.top > top) top = B.top; }
  }
  return top;
}
function zBlocked(g, x, z) {
  for (const [ox, oz] of [[0, 0], [ZR, 0], [-ZR, 0], [0, ZR], [0, -ZR]]) {
    const k = cellOf(g, x + ox, z + oz);
    if (k < 0 || g.solid[k]) return true;
  }
  return false;
}
function los(g, x0, z0, x1, z1) {
  const d = Math.hypot(x1 - x0, z1 - z0), n = Math.ceil(d / (g.c * 0.7));
  for (let s = 1; s < n; s++) {
    const k = cellOf(g, x0 + (x1 - x0) * s / n, z0 + (z1 - z0) * s / n);
    if (k < 0 || g.solid[k]) return false;
  }
  return true;
}
function openSpot(g, x, z) {  // nearest place you fit
  for (let r = 0.5; r < 40; r += 0.5) for (let a = 0; a < 24; a++) {
    const px = x + Math.cos(a / 24 * Math.PI * 2) * r, pz = z + Math.sin(a / 24 * Math.PI * 2) * r;
    if (!blocked(g, px, pz, 0, 5.6)) return [px, pz];
  }
  return null;
}
function triArea(t) {
  const ax = t[3] - t[0], ay = t[4] - t[1], az = t[5] - t[2], bx = t[6] - t[0], by = t[7] - t[1], bz = t[8] - t[2];
  return Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx) / 2;
}

// ---------- looks ----------
function softTexture() {
  if (typeof document === "undefined" || !document.createElement("canvas").getContext) return null;
  const cv = document.createElement("canvas");
  cv.width = cv.height = 64;
  const x = cv.getContext("2d");
  if (!x) return null;
  const gr = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, "rgba(255,255,255,1)"); gr.addColorStop(0.4, "rgba(255,255,255,.5)"); gr.addColorStop(1, "rgba(255,255,255,0)");
  x.fillStyle = gr; x.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(cv);
}
function makeGun(keep) {
  const g = new THREE.Group();
  const metal = keep(new THREE.MeshStandardMaterial({ color: 0x23262a, metalness: 0.7, roughness: 0.35, emissive: 0x0d0e10 }));
  const grip = keep(new THREE.MeshStandardMaterial({ color: 0x15161a, roughness: 0.8, emissive: 0x08080a }));
  const sleeve = keep(new THREE.MeshStandardMaterial({ color: 0x272c24, roughness: 0.95, emissive: 0x080a08 }));
  const box = (w, h, d, m, x, y, z, rx = 0) => { const o = new THREE.Mesh(keep(new THREE.BoxGeometry(w, h, d)), m); o.position.set(x, y, z); o.rotation.x = rx; g.add(o); return o; };
  box(0.12, 0.13, 0.56, metal, 0, 0, -0.08);           // slide
  box(0.11, 0.07, 0.44, grip, 0, -0.09, -0.04);        // frame
  box(0.1, 0.3, 0.15, grip, 0, -0.22, 0.12, 0.28);     // grip
  box(0.03, 0.03, 0.03, metal, 0, 0.08, -0.33);        // front sight
  box(0.08, 0.03, 0.03, metal, 0, 0.08, 0.17);         // back sight
  box(0.15, 0.17, 0.2, grip, 0, -0.2, 0.16, 0.28);     // hand
  box(0.18, 0.18, 0.8, sleeve, 0.04, -0.36, 0.55, 0.45);  // arm
  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.0, -0.38);
  g.add(muzzle);
  const tex = softTexture();
  const fm = keep(new THREE.SpriteMaterial({ map: tex, color: 0xffd27a, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
  const flash = new THREE.Sprite(fm);
  flash.scale.setScalar(0.45);
  flash.visible = false;
  muzzle.add(flash);
  if (tex) keep(tex);
  return { g, muzzle, flash, kick: 0 };
}
function makeZombieKit(keep) {
  const geo = {
    leg: new THREE.BoxGeometry(0.42, 2.7, 0.45).translate(0, -1.35, 0),
    torso: new THREE.BoxGeometry(1.3, 1.9, 0.65).translate(0, 0.95, 0),
    head: new THREE.BoxGeometry(0.8, 0.85, 0.8).translate(0, 0.42, 0),
    arm: new THREE.BoxGeometry(0.32, 2.1, 0.32).translate(0, -1.05, 0),
    eye: new THREE.BoxGeometry(0.14, 0.07, 0.04),
  };
  const skins = [0x6c8558, 0x7b8c66, 0x5b704c, 0x8a8f6a].map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.9 }));
  const shirts = [0x3b3f52, 0x4f3a2c, 0x5a2a2a, 0x3d4a3a, 0x55534a].map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.95 }));
  const pants = [0x23262d, 0x2f2a24, 0x1d2430].map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.95 }));
  const eyeMat = new THREE.MeshBasicMaterial({ color: 0xff3018 });
  const pick = (a) => a[(Math.random() * a.length) | 0];
  const tex = softTexture();
  const shared = {
    cube: new THREE.BoxGeometry(1, 1, 1),
    drop: new THREE.IcosahedronGeometry(1, 0),
    disc: new THREE.CircleGeometry(1, 10),
    shard: new THREE.BufferGeometry(),
    glass: new THREE.MeshStandardMaterial({ color: 0xa9cdea, transparent: true, opacity: 0.55, metalness: 0.3, roughness: 0.05, side: THREE.DoubleSide }),
    blood: new THREE.MeshStandardMaterial({ color: 0x6b0606, roughness: 0.3 }),
    splat: new THREE.MeshStandardMaterial({ color: 0x3e0404, roughness: 0.25, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }),
    hole: new THREE.MeshBasicMaterial({ color: 0x0b0b0b, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }),
    wood: new THREE.MeshStandardMaterial({ color: 0x5a4330, roughness: 0.9 }),
    dirt: new THREE.MeshStandardMaterial({ color: 0x3a3127, roughness: 1 }),
    tracer: new THREE.LineBasicMaterial({ color: 0xffe2a0, transparent: true, opacity: 0.8 }),
  };
  shared.shard.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 1, 0.1, 0, 0.35, 0.9, 0], 3));
  shared.shard.computeVertexNormals();
  const chips = new Map(), puffs = new Map();
  return {
    ...shared,
    chip(color) {  // wall bits, the colour of the wall
      const k = color.getHex();
      if (!chips.has(k)) chips.set(k, new THREE.MeshStandardMaterial({ color, roughness: 1 }));
      return chips.get(k);
    },
    puff(color) {
      if (!puffs.has(color)) puffs.set(color, new THREE.SpriteMaterial({ map: tex, color, transparent: true, opacity: 0.45, depthWrite: false }));
      return puffs.get(color).clone();
    },
    make(runner) {
      const g = new THREE.Group();
      g.rotation.order = "YXZ";
      const skin = pick(skins), shirt = pick(shirts), pant = pick(pants);
      const part = (geom, mat, name, x, y, z) => { const m = new THREE.Mesh(geom, mat); m.position.set(x, y, z); m.castShadow = true; m.userData.part = name; return m; };
      const legL = part(geo.leg, pant, "limb", -0.25, 2.7, 0), legR = part(geo.leg, pant, "limb", 0.25, 2.7, 0);
      const upper = new THREE.Group();
      upper.position.y = 2.7;
      const torso = part(geo.torso, shirt, "body", 0, 0, 0);
      const head = part(geo.head, skin, "head", 0, 1.95, 0.05);
      const eyeL = new THREE.Mesh(geo.eye, eyeMat), eyeR = new THREE.Mesh(geo.eye, eyeMat);
      eyeL.position.set(-0.18, 0.5, 0.41); eyeR.position.set(0.18, 0.5, 0.41);
      head.add(eyeL, eyeR);
      const armL = part(geo.arm, skin, "limb", -0.82, 1.75, 0), armR = part(geo.arm, skin, "limb", 0.82, 1.75, 0);
      upper.add(torso, head, armL, armR);
      g.add(legL, legR, upper);
      const scale = rand(0.92, 1.08);
      g.scale.setScalar(scale);
      const zb = { g, upper, head, armL, armR, legL, legR, parts: [legL, legR, torso, head, armL, armR], runner, lean: runner ? 0.38 : rand(0.12, 0.25), tilt: rand(-0.25, 0.25) };
      for (const m of zb.parts) m.userData.zombie = zb;
      return zb;
    },
    pose(zb, dt, speed, rising) {
      zb.phase += dt * (1.2 + speed * 0.55);
      const s = Math.sin(zb.phase), sway = Math.sin(zb.phase * 0.5);
      const stride = speed ? Math.min(0.75, 0.25 + speed * 0.05) : 0.05;
      zb.legL.rotation.x = s * stride; zb.legR.rotation.x = -s * stride;
      const reachUp = rising ? -0.6 - Math.random() * 0.1 : -1.35;
      let swing = 0;
      if (zb.attackT > 0) swing = Math.sin(Math.PI * (1 - zb.attackT / 0.45)) * 1.1;
      zb.armL.rotation.x = reachUp + 0.12 * Math.sin(zb.phase * 0.7) + swing;
      zb.armR.rotation.x = reachUp + 0.12 * Math.sin(zb.phase * 0.7 + 1.7) + swing;
      zb.armL.rotation.z = -0.08; zb.armR.rotation.z = 0.08;
      zb.upper.rotation.x = zb.lean + (zb.attackT > 0 ? 0.2 : 0) + (zb.y > 0.5 ? 0.35 : 0);
      zb.upper.rotation.z = 0.09 * sway;
      zb.head.rotation.z = zb.tilt + 0.1 * sway;
      zb.head.rotation.x = -0.15;
    },
    dispose() {
      for (const x of [...Object.values(geo), ...skins, ...shirts, ...pants, eyeMat, ...chips.values(), ...puffs.values()]) x.dispose();
      for (const x of Object.values(shared)) x.dispose();
      if (tex) tex.dispose();
    },
  };
}

// ---------- sound: recordings (vendor/sounds/zombie, credited in vendor/sounds/CREDITS.txt) ----------
// Each zombie has its own voice placed where it stands, so you hear them coming from that side.
const CLIPS = ["groan1", "groan2", "groan3", "groan4", "groan5", "groan6", "scream1", "scream2", "scream3", "scream4", "hit1", "hit2", "die1", "rise",
  "step1", "step2", "step3", "bite", "shot", "dry", "mag", "slide", "glass1", "glass2", "hurt1", "hurt2", "punch", "heart", "thunder", "wind",
  "crack", "thud", "squish", "horde"];
const clipCache = new Map();  // name -> Promise<ArrayBuffer>, fetched once per page
const fetchClip = (name) => {
  if (!clipCache.has(name)) clipCache.set(name, fetch(new URL(`./vendor/sounds/zombie/${name}.mp3`, import.meta.url)).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null));
  return clipCache.get(name);
};
function makeSound(ac) {
  const none = new Proxy({}, { get: () => () => null });
  if (!ac) return none;
  if (ac.state === "suspended") ac.resume().catch(() => {});
  const out = ac.createDynamicsCompressor();
  out.threshold.value = -14; out.ratio.value = 4;
  out.connect(ac.destination);
  const master = ac.createGain(); master.gain.value = 0.9; master.connect(out);
  const input = ac.createGain(); input.connect(master);
  // a little room around everything
  const verb = ac.createConvolver(), send = ac.createGain();
  send.gain.value = 0.14;
  verb.buffer = (() => { const n = ac.sampleRate * 1.8, b = ac.createBuffer(2, n, ac.sampleRate); for (let ch = 0; ch < 2; ch++) { const d = b.getChannelData(ch); for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 3.5); } return b; })();
  input.connect(send).connect(verb).connect(master);
  const buffers = new Map();
  let closed = false;
  for (const name of CLIPS) fetchClip(name).then((data) => (data && !closed ? ac.decodeAudioData(data.slice(0)) : null)).then((b) => { if (b) buffers.set(name, b); if (name === "wind" && b) startWind(); }).catch(() => {});
  let voices = 0;
  const pick = (list) => list[(Math.random() * list.length) | 0];
  // play a clip (or one of a list) into dest: rate shifts pitch and speed, gain its loudness
  function play(names, dest, { rate = 1, gain = 1, when = 0, loop = false } = {}) {
    const name = Array.isArray(names) ? pick(names) : names, b = buffers.get(name);
    if (!b || closed) return null;
    const s = ac.createBufferSource(), g = ac.createGain();
    s.buffer = b; s.loop = loop; s.playbackRate.value = rate;
    g.gain.value = gain;
    s.connect(g).connect(dest || input);
    s.start(ac.currentTime + when);
    if (!loop) { voices++; s.onended = () => { voices--; }; }
    return { s, g };
  }
  function at(p, x, y, z) {
    if (!p) return;
    if (p.positionX) { p.positionX.value = x; p.positionY.value = y; p.positionZ.value = z; } else p.setPosition(x, y, z);
  }
  function voice(x, y, z) {
    const p = ac.createPanner();
    p.panningModel = "HRTF"; p.distanceModel = "inverse"; p.refDistance = 7; p.rolloffFactor = 1.1; p.maxDistance = 500;
    at(p, x, y, z);
    p.connect(input);
    return p;
  }
  const spot = (v) => (v ? voice(v.x, v.y, v.z) : input);
  const vary = (k = 0.08) => 1 + (Math.random() * 2 - 1) * k;
  let wind = null;
  function startWind() {
    if (wind || closed || !started) return;
    wind = play("wind", master, { loop: true, gain: 0.35 });
  }
  let started = false;
  const GROANS = ["groan1", "groan2", "groan3", "groan4", "groan5", "groan6"], SCREAMS = ["scream1", "scream2", "scream3", "scream4"];
  return {
    voice, at,
    drop(p) { if (p) setTimeout(() => { try { p.disconnect(); } catch { /* gone */ } }, 4000); },
    listen(cam) {
      const l = ac.listener, p = cam.getWorldPosition(new THREE.Vector3()), f = cam.getWorldDirection(new THREE.Vector3());
      if (l.positionX) {
        l.positionX.value = p.x; l.positionY.value = p.y; l.positionZ.value = p.z;
        l.forwardX.value = f.x; l.forwardY.value = f.y; l.forwardZ.value = f.z;
        l.upX.value = 0; l.upY.value = 1; l.upZ.value = 0;
      } else { l.setPosition(p.x, p.y, p.z); l.setOrientation(f.x, f.y, f.z, 0, 1, 0); }
    },
    start() { started = true; startWind(); play("thunder", master, { gain: 0.8 }); },
    shot() {
      if (ac.state === "suspended") ac.resume().catch(() => {});  // a click always may
      play("shot", input, { rate: vary(0.04), gain: 0.3 });
    },
    dry() { play("dry", input, { gain: 0.8 }); },
    reload() { play("mag", input, { when: 0.15, gain: 0.9 }); play("slide", input, { when: 0.85, gain: 0.9 }); },
    jump() {},
    land() { play("thud", input, { rate: 0.8, gain: 0.35 }); },
    glass(v) { play(["glass1", "glass1", "glass2"], spot(v), { rate: vary(0.06), gain: 1 }); },
    tink() {},
    impact(v) { if (voices < 24) play("crack", spot(v), { rate: rand(1.3, 1.7), gain: 0.45 }); },
    crack(v) { play("crack", spot(v), { rate: vary(0.1), gain: 0.9 }); },
    thud(p, k = 1, v) { play("thud", p || spot(v), { rate: vary(0.06) * (k < 1 ? 1.1 : 0.85), gain: 0.9 * k }); },
    flesh(p) { play("squish", p, { rate: vary(0.12), gain: 0.8 }); },
    swipe(p) { play("bite", p, { rate: vary(0.1), gain: 0.7 }); },
    step(p) { if (voices < 20) play(["step1", "step2", "step3"], p, { rate: vary(0.12), gain: 0.5 }); },
    groan(p, pitch = 1) { if (voices < 16) play(GROANS, p, { rate: pitch * vary(0.05), gain: 0.85 }); },
    scream(p, pitch = 1) { if (voices < 20) play(SCREAMS, p, { rate: pitch * vary(0.05), gain: 1 }); },
    die(p, pitch = 1) { play("die1", p, { rate: pitch * vary(0.06), gain: 1 }); },
    rise(p, pitch = 1) { play("rise", p, { rate: pitch * vary(0.05), gain: 0.8 }); },
    pain(p, pitch = 1) { play(["hit1", "hit2"], p, { rate: pitch * vary(0.05), gain: 0.9 }); },
    hurt() { play(["hurt1", "hurt2"], input, { rate: vary(0.05), gain: 0.9 }); play("punch", input, { gain: 0.7 }); },
    heart() { play("heart", master, { gain: 0.8 }); },
    thunder() { play("thunder", master, { rate: vary(0.05), gain: 0.9 }); },
    sting() { play("horde", master, { gain: 0.55 }); },
    cleared() {},
    over() { play("horde", master, { rate: 0.85, gain: 0.7 }); play("thunder", master, { rate: 0.9, gain: 0.8 }); },
    close() {
      closed = true;
      if (wind) { try { wind.s.stop(); } catch { /* stopped */ } }
      master.gain.setTargetAtTime(0, ac.currentTime, 0.08);
      setTimeout(() => ac.close().catch(() => {}), 400);
    },
  };
}

// ---------- the HUD ----------
const HUD = `<div class="zg-dark"></div><div class="zg-vig"></div>
<div class="zg-cross"><i class="t"></i><i class="b"></i><i class="l"></i><i class="r"></i></div>
<div class="zg-score"><span>Zombies shot</span><b class="zg-kills">0</b><span class="zg-wave">Wave 1</span></div>
<div class="zg-hp"><span>Health <em class="zg-hpn">100</em></span><div class="zg-bar"><div class="zg-fill"></div></div></div>
<div class="zg-ammo"><b class="zg-mag">${MAG}</b><span> / ${MAG}</span><div class="zg-reload" hidden>Reloading</div></div>
<div class="zg-banner"><div class="zg-big"></div><div class="zg-small"></div></div>
<div class="zg-hint"><kbd>WASD</kbd> move <kbd>Shift</kbd> run <kbd>Space</kbd> jump <kbd>C</kbd> crouch <kbd>Click</kbd> shoot <kbd>R</kbd> reload · type <b>zombie</b> to leave</div>
<div class="zg-pause" hidden><div><b>Paused</b><span>Click to keep fighting · type <em>zombie</em> to leave</span></div></div>
<div class="zg-over" hidden><div class="zg-card"><h1>You died</h1><p class="zg-over-n"></p><p class="zg-over-sub"></p>
<div class="zg-btns"><button type="button" class="zg-again">Play again</button><button type="button" class="zg-out">Back to daniclean</button></div></div></div>`;
const CSS = `
.zg{position:absolute;inset:0;z-index:6;overflow:hidden;container-type:size;pointer-events:none;user-select:none;color:#e9e3d6;font:600 12px/1.25 system-ui,-apple-system,"Segoe UI",sans-serif;letter-spacing:.08em;text-transform:uppercase}
.zg [hidden]{display:none!important}
.zg-dark{position:absolute;inset:0;background:radial-gradient(ellipse at center,transparent 50%,rgba(0,0,0,.6) 100%)}
.zg-vig{position:absolute;inset:0;opacity:0;background:radial-gradient(ellipse at center,transparent 40%,rgba(140,0,0,.85) 100%)}
.zg-cross{position:absolute;left:50%;top:50%;--gap:6px}
.zg-cross i{position:absolute;background:#f3ede2;box-shadow:0 0 2px rgba(0,0,0,.9);transition:all .05s}
.zg-cross .t,.zg-cross .b{width:2px;height:9px;left:-1px}
.zg-cross .l,.zg-cross .r{height:2px;width:9px;top:-1px}
.zg-cross .t{bottom:var(--gap)}.zg-cross .b{top:var(--gap)}.zg-cross .l{right:var(--gap)}.zg-cross .r{left:var(--gap)}
.zg-score{position:absolute;right:26px;top:20px;text-align:right;text-shadow:0 1px 3px #000}
.zg-score b{display:block;font-size:40px;line-height:1.05;font-weight:850;color:#fff;letter-spacing:0}
.zg-score span{display:block;color:#b9b2a5}
.zg-hp{position:absolute;left:26px;bottom:26px;width:min(280px,40vw);text-shadow:0 1px 3px #000}
.zg-hp em{font-style:normal;color:#fff;margin-left:6px}
.zg-bar{margin-top:6px;height:12px;border-radius:2px;background:rgba(255,255,255,.1);box-shadow:inset 0 0 0 1px rgba(255,255,255,.28);overflow:hidden}
.zg-fill{height:100%;width:100%;background:linear-gradient(90deg,#6d0a0a,#d3262a);transition:width .25s}
.zg-hp.low .zg-fill{animation:zgpulse .7s ease-in-out infinite}
@keyframes zgpulse{50%{filter:brightness(1.8)}}
.zg-ammo{position:absolute;right:26px;bottom:24px;text-align:right;text-shadow:0 1px 3px #000;color:#b9b2a5}
.zg-ammo b{font-size:34px;font-weight:850;color:#fff;letter-spacing:0}
.zg-reload{color:#e0b04a;margin-top:2px}
.zg-banner{position:absolute;left:0;right:0;top:27%;text-align:center;opacity:0;transition:opacity .7s;text-shadow:0 0 22px rgba(190,0,0,.75),0 2px 4px #000}
.zg-big{font-size:clamp(28px,5vw,52px);font-weight:900;letter-spacing:.22em;color:#e2dacb}
.zg-small{margin-top:8px;font-size:13px;letter-spacing:.3em;color:#c9a9a0}
.zg-hint{position:absolute;left:50%;bottom:78px;transform:translateX(-50%);white-space:nowrap;font-size:11px;color:rgba(233,227,214,.75);transition:opacity 1.5s;text-shadow:0 1px 2px #000}
@container (max-width:760px){.zg-hint{display:none}}
.zg kbd{display:inline-block;min-width:14px;padding:1px 5px;margin:0 2px 0 8px;border-radius:3px;border:1px solid rgba(255,255,255,.3);font:inherit;font-size:10px;text-align:center}
.zg-pause{position:absolute;inset:0;display:grid;place-items:center;background:rgba(0,0,0,.5);text-align:center}
.zg-pause b{display:block;font-size:34px;font-weight:900;letter-spacing:.3em;margin-bottom:10px}
.zg-pause em{font-style:normal;color:#e05a4a}
.zg-over{position:absolute;inset:0;display:grid;place-items:center;pointer-events:auto;opacity:0;transition:opacity 1.2s;background:radial-gradient(ellipse at center,rgba(70,0,0,.78),rgba(0,0,0,.94))}
.zg-card{text-align:center;padding:20px}
.zg-over h1{margin:0 0 18px;font-size:clamp(40px,8vw,84px);font-weight:900;letter-spacing:.28em;color:#c81e1e;text-shadow:0 0 30px rgba(200,0,0,.6)}
.zg-over-n{margin:0;font-size:clamp(20px,3vw,30px);font-weight:800;color:#fff;letter-spacing:.12em}
.zg-over-sub{margin:10px 0 28px;color:#b9a9a2;letter-spacing:.16em}
.zg-btns{display:flex;gap:12px;justify-content:center;flex-wrap:wrap}
.zg-btns button{font:inherit;font-size:13px;letter-spacing:.14em;text-transform:uppercase;padding:11px 20px;border-radius:3px;cursor:pointer;border:1px solid rgba(255,255,255,.35);background:transparent;color:#eee}
.zg-btns button:hover{background:rgba(255,255,255,.1)}
.zg-btns .zg-again{background:#b51c1c;border-color:#b51c1c;color:#fff}
.zg-btns .zg-again:hover{background:#d22424}
`;
