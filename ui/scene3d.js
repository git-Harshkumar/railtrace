/* RailTrace 3D scene: a train in a daylight landscape, in three.js.
 *
 * What is real here and what is built for the picture, because this file draws
 * a lot of scenery:
 *  - the stops, their order and the line between them are the timetable's. The
 *    dataset has station coordinates and distances and nothing about the rails,
 *    so the track between two stations is that straight line, eased where it
 *    turns at a stop.
 *  - where the train is on that line is the timetable's, from the API's
 *    position call. It stands still at a station for that stop's halt and moves
 *    on when the halt is over, because the schedule says so, not because the
 *    scene decided.
 *  - the ground, fields, trees, the station and the train are a model built for
 *    the scene. The train's livery carries no operator's name or mark, and the
 *    page says all of this on screen.
 */

import * as THREE from './vendor/three/three.module.js';

const M_PER_DEG_LAT = 110574;
const M_PER_DEG_LON = 111320;

const WINDOW_M = 1600;        // track built either side of the train
const RECENTRE_M = 260;       // rebuild the window once the train has moved this far
const GAUGE = 1.676;          // Indian broad gauge, metres
const TRACK2 = 4.6;           // the second track, centre to centre
const COACH_LEN = 21.5;
const COACH_GAP = 1.1;

const S = {
  renderer: null, scene: null, camera: null,
  world: null, train: null, clock: null, sky: null,
  route: null, anchor: null,
  position: null, trainPos: null, built: false,
  yaw: 1.98, pitch: 0.34, dist: 132,
  targetYaw: 1.98, targetPitch: 0.34, targetDist: 132,
  canvas: null, onFrame: null, mirror: null, mirrorCtx: null,
  sun: null, hemi: null,
  snapCam: true, frac: 0, legSeconds: 60,
  drag: null, trainLen: 0, locoLen: 0,
  nextStation: null, legFrom: null, legTo: null, track: null,
};

/* ------------------------------------------------------------- geometry */

function latLonToM(lat, lon, anchor) {
  const kx = M_PER_DEG_LON * Math.cos((anchor.lat0 * Math.PI) / 180);
  return { x: (lon - anchor.lon0) * kx, z: -(lat - anchor.lat0) * M_PER_DEG_LAT };
}

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

function rand(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function norm(x, z) {
  const l = Math.hypot(x, z) || 1;
  return { x: x / l, z: z / l };
}

/* The line through the stops inside the window, with the turn at each station
 * eased so the track curves instead of kinking. */
function localTrack(position) {
  const stops = S.route.stops;
  const legIdx = position.legIndex;
  const f = position.fraction;
  const pa = latLonToM(stops[legIdx].lat, stops[legIdx].lon, S.anchor);
  const pb = latLonToM(stops[legIdx + 1].lat, stops[legIdx + 1].lon, S.anchor);
  const here = { x: pa.x + (pb.x - pa.x) * f, z: pa.z + (pb.z - pa.z) * f };

  const fwd = [here];
  let acc = 0;
  for (let i = legIdx; i + 1 < stops.length && acc < WINDOW_M; i += 1) {
    const from = i === legIdx ? here : latLonToM(stops[i].lat, stops[i].lon, S.anchor);
    const to = latLonToM(stops[i + 1].lat, stops[i + 1].lon, S.anchor);
    fwd.push(to);
    acc += Math.hypot(to.x - from.x, to.z - from.z);
  }
  const back = [];
  acc = 0;
  for (let i = legIdx; i >= 0 && acc < WINDOW_M; i -= 1) {
    const at = latLonToM(stops[i].lat, stops[i].lon, S.anchor);
    back.push(at);
    acc += Math.hypot(at.x - here.x, at.z - here.z);
  }
  back.reverse();
  const all = back.concat(fwd.slice(1));
  if (all.length < 2) all.push({ x: here.x + 1, z: here.z });

  const eased = [all[0]];
  for (let i = 1; i + 1 < all.length; i += 1) {
    const p0 = all[i - 1]; const p1 = all[i]; const p2 = all[i + 1];
    const v1 = norm(p1.x - p0.x, p1.z - p0.z);
    const v2 = norm(p2.x - p1.x, p2.z - p1.z);
    const dot = v1.x * v2.x + v1.z * v2.z;
    const r = 170;
    const l1 = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    const l2 = Math.hypot(p2.x - p1.x, p2.z - p1.z);
    if (dot > 0.9975 || l1 < 3 * r || l2 < 3 * r) { eased.push(p1); continue; }
    const s = { x: p1.x - v1.x * r, z: p1.z - v1.z * r };
    const e = { x: p1.x + v2.x * r, z: p1.z + v2.z * r };
    eased.push(s);
    for (let k = 1; k <= 8; k += 1) {
      const t = k / 9; const mt = 1 - t;
      eased.push({
        x: mt * mt * s.x + 2 * mt * t * p1.x + t * t * e.x,
        z: mt * mt * s.z + 2 * mt * t * p1.z + t * t * e.z,
      });
    }
    eased.push(e);
  }
  eased.push(all[all.length - 1]);

  const step = 8;
  const out = [{ x: eased[0].x, z: eased[0].z, d: 0 }];
  let total = 0;
  for (let i = 1; i < eased.length; i += 1) {
    const p0 = eased[i - 1]; const p1 = eased[i];
    const seg = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    if (seg < 1e-6) continue;
    const n = Math.max(1, Math.round(seg / step));
    for (let k = 1; k <= n; k += 1) {
      const t = k / n;
      total += seg / n;
      out.push({ x: p0.x + (p1.x - p0.x) * t, z: p0.z + (p1.z - p0.z) * t, d: total });
    }
  }
  return { points: out, here, length: total };
}

function ribbon(points, half, y) {
  const pos = [];
  const idx = [];
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    const q = points[Math.min(points.length - 1, i + 1)];
    const o = points[Math.max(0, i - 1)];
    const t = norm(q.x - o.x, q.z - o.z);
    const n = { x: -t.z, z: t.x };
    pos.push(p.x + n.x * half, y, p.z + n.z * half);
    pos.push(p.x - n.x * half, y, p.z - n.z * half);
    if (i > 0) {
      const a = (i - 1) * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function offsetLine(pts, off) {
  return pts.map((p, i) => {
    const q = pts[Math.min(pts.length - 1, i + 1)];
    const o = pts[Math.max(0, i - 1)];
    const t = norm(q.x - o.x, q.z - o.z);
    return { x: p.x - t.z * off, z: p.z + t.x * off, d: p.d };
  });
}

function pointAt(pts, d) {
  if (!pts.length) return null;
  if (d <= pts[0].d) {
    const q = pts[Math.min(1, pts.length - 1)];
    const t = norm(q.x - pts[0].x, q.z - pts[0].z);
    return { x: pts[0].x, z: pts[0].z, tx: t.x, tz: t.z };
  }
  const last = pts[pts.length - 1];
  if (d >= last.d) {
    const o = pts[Math.max(0, pts.length - 2)];
    const t = norm(last.x - o.x, last.z - o.z);
    return { x: last.x, z: last.z, tx: t.x, tz: t.z };
  }
  let lo = 0; let hi = pts.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].d <= d) lo = mid; else hi = mid;
  }
  const a = pts[lo]; const b = pts[hi];
  const f = (d - a.d) / Math.max(1e-6, b.d - a.d);
  const t = norm(b.x - a.x, b.z - a.z);
  return { x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f, tx: t.x, tz: t.z };
}

function nearestOnTrack(pts, p) {
  let best = null;
  for (let i = 0; i < pts.length; i += 1) {
    const q = pts[i];
    const d = Math.hypot(q.x - p.x, q.z - p.z);
    if (!best || d < best.d) {
      const n = pts[Math.min(pts.length - 1, i + 1)];
      const o = pts[Math.max(0, i - 1)];
      const t = norm(n.x - o.x, n.z - o.z);
      best = { d, dist: q.d, x: q.x, z: q.z, tx: t.x, tz: t.z };
    }
  }
  return best;
}

/* --------------------------------------------------------------- models */

const MAT = {};
const GEO = {};

function makeGroundTexture() {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 512;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#7ea951';
  ctx.fillRect(0, 0, 512, 512);
  const r = rand(9182);
  const greens = ['#88b45a', '#75a049', '#93bd63', '#6d9843', '#82ad55', '#9ac169'];
  // broad fields first, soft edged, so the ground reads as farmland
  for (let i = 0; i < 70; i += 1) {
    ctx.fillStyle = greens[Math.floor(r() * greens.length)];
    ctx.globalAlpha = 0.22 + r() * 0.3;
    const x = r() * 512; const y = r() * 512;
    const w = 40 + r() * 150; const h = 40 + r() * 150;
    ctx.beginPath();
    ctx.ellipse(x, y, w, h, r() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }
  for (let i = 0; i < 1400; i += 1) {
    ctx.fillStyle = greens[Math.floor(r() * greens.length)];
    ctx.globalAlpha = 0.12 + r() * 0.3;
    const x = r() * 512; const y = r() * 512;
    const rad = 3 + r() * 26;
    ctx.beginPath();
    ctx.ellipse(x, y, rad, rad * (0.5 + r()), r() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(5, 5);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function materials() {
  MAT.body = new THREE.MeshStandardMaterial({ color: 0x2f5fae, roughness: 0.42, metalness: 0.18 });
  MAT.band = new THREE.MeshStandardMaterial({ color: 0xf6f4ec, roughness: 0.5 });
  MAT.roof = new THREE.MeshStandardMaterial({ color: 0xdfe3e7, roughness: 0.6, metalness: 0.2 });
  MAT.glass = new THREE.MeshStandardMaterial({ color: 0x1c2b37, roughness: 0.06, metalness: 0.9 });
  MAT.under = new THREE.MeshStandardMaterial({ color: 0x2b2f35, roughness: 0.85 });
  MAT.dark = new THREE.MeshStandardMaterial({ color: 0x1b1e22, roughness: 0.9 });
  MAT.steel = new THREE.MeshStandardMaterial({ color: 0x9aa1a8, roughness: 0.4, metalness: 0.85 });
  MAT.wheel = new THREE.MeshStandardMaterial({ color: 0x3b4045, roughness: 0.7, metalness: 0.5 });
  MAT.front = new THREE.MeshStandardMaterial({ color: 0xf0c53c, roughness: 0.5 });
  MAT.rail = new THREE.MeshStandardMaterial({ color: 0x8a8d90, roughness: 0.32, metalness: 0.9 });
  MAT.ballast = new THREE.MeshStandardMaterial({ color: 0x9a9488, roughness: 1 });
  MAT.ballastEdge = new THREE.MeshStandardMaterial({ color: 0x847f74, roughness: 1 });
  MAT.sleeper = new THREE.MeshStandardMaterial({ color: 0x6b5f54, roughness: 1 });
  MAT.grass = new THREE.MeshStandardMaterial({ map: null, color: 0xffffff, roughness: 1 });
  MAT.trunk = new THREE.MeshStandardMaterial({ color: 0x6b4f34, roughness: 1 });
  MAT.leaf = new THREE.MeshStandardMaterial({ color: 0x4e7d36, roughness: 1 });
  MAT.leaf2 = new THREE.MeshStandardMaterial({ color: 0x5f9140, roughness: 1 });
  MAT.platform = new THREE.MeshStandardMaterial({ color: 0xc9c3b6, roughness: 0.9 });
  MAT.platformEdge = new THREE.MeshStandardMaterial({ color: 0xe8d98a, roughness: 0.85 });
  MAT.canopy = new THREE.MeshStandardMaterial({ color: 0xe7e2d6, roughness: 0.75 });
  MAT.post = new THREE.MeshStandardMaterial({ color: 0x59606a, roughness: 0.6, metalness: 0.5 });
  MAT.wall = new THREE.MeshStandardMaterial({ color: 0xc08f68, roughness: 0.9 });
  MAT.slate = new THREE.MeshStandardMaterial({ color: 0x7a6153, roughness: 0.9 });
  MAT.mast = new THREE.MeshStandardMaterial({ color: 0x5d6268, roughness: 0.6, metalness: 0.5 });
  MAT.lamp = new THREE.MeshStandardMaterial({ color: 0xfff8e0, emissive: 0xfff0c0, emissiveIntensity: 0.5 });
}

function sharedGeometry() {
  GEO.body = new THREE.BoxGeometry(2.9, 2.45, COACH_LEN);
  GEO.band = new THREE.BoxGeometry(2.94, 0.62, COACH_LEN - 1.6);
  GEO.window = new THREE.BoxGeometry(2.98, 0.58, 15.0);
  GEO.roof = new THREE.CylinderGeometry(1.46, 1.46, COACH_LEN, 18);
  GEO.roof.rotateX(Math.PI / 2);
  GEO.roof.scale(1, 0.34, 1);
  GEO.under = new THREE.BoxGeometry(2.7, 0.42, COACH_LEN - 0.8);
  GEO.door = new THREE.BoxGeometry(0.08, 1.9, 0.95);
  GEO.bogie = new THREE.BoxGeometry(2.3, 0.42, 3.1);
  GEO.wheel = new THREE.CylinderGeometry(0.46, 0.46, 0.13, 12);
  GEO.buffer = new THREE.CylinderGeometry(0.17, 0.17, 0.5, 8);
  GEO.lampbox = new THREE.BoxGeometry(0.4, 0.28, 0.1);
  GEO.pantoBase = new THREE.BoxGeometry(1.9, 0.1, 0.16);
  GEO.pantoArm = new THREE.BoxGeometry(0.08, 1.9, 0.08);
  GEO.pantoBar = new THREE.BoxGeometry(1.9, 0.06, 0.12);
}

function makeBogie() {
  const g = new THREE.Group();
  const frame = new THREE.Mesh(GEO.bogie, MAT.under);
  frame.position.y = 0.62;
  g.add(frame);
  for (const dz of [-1.05, 1.05]) {
    for (const dx of [-1.02, 1.02]) {
      const w = new THREE.Mesh(GEO.wheel, MAT.wheel);
      w.rotation.z = Math.PI / 2;
      w.position.set(dx, 0.46, dz);
      g.add(w);
    }
  }
  return g;
}

function addPantograph(g, y, z) {
  const base = new THREE.Mesh(GEO.pantoBase, MAT.steel);
  base.position.set(0, y, z);
  g.add(base);
  const a1 = new THREE.Mesh(GEO.pantoArm, MAT.steel);
  a1.position.set(0, y + 0.85, z + 0.6);
  a1.rotation.x = 0.55;
  g.add(a1);
  const a2 = new THREE.Mesh(GEO.pantoArm, MAT.steel);
  a2.position.set(0, y + 1.65, z - 0.6);
  a2.rotation.x = -0.55;
  g.add(a2);
  const bar = new THREE.Mesh(GEO.pantoBar, MAT.steel);
  bar.position.set(0, y + 2.2, z - 1.1);
  g.add(bar);
}

function makeCoach(withPanto) {
  const g = new THREE.Group();
  const under = new THREE.Mesh(GEO.under, MAT.under);
  under.position.y = 0.95;
  g.add(under);

  const body = new THREE.Mesh(GEO.body, MAT.body);
  body.position.y = 2.42;
  body.castShadow = true;
  body.receiveShadow = true;
  g.add(body);

  const band = new THREE.Mesh(GEO.band, MAT.band);
  band.position.y = 3.12;
  g.add(band);

  for (const side of [-1, 1]) {
    const win = new THREE.Mesh(GEO.window, MAT.glass);
    win.position.set(side * 1.47, 3.12, 0);
    g.add(win);
    for (const dz of [-8.6, 8.6]) {
      const d = new THREE.Mesh(GEO.door, MAT.dark);
      d.position.set(side * 1.47, 2.35, dz);
      g.add(d);
    }
  }

  const roof = new THREE.Mesh(GEO.roof, MAT.roof);
  roof.position.y = 3.6;
  roof.castShadow = true;
  g.add(roof);

  for (const dz of [-7.2, 7.2]) {
    const b = makeBogie();
    b.position.z = dz;
    g.add(b);
  }
  for (const dz of [-COACH_LEN / 2, COACH_LEN / 2]) {
    for (const dx of [-0.85, 0.85]) {
      const buf = new THREE.Mesh(GEO.buffer, MAT.steel);
      buf.rotation.x = Math.PI / 2;
      buf.position.set(dx, 1.0, dz);
      g.add(buf);
    }
  }
  if (withPanto) addPantograph(g, 3.85, -4);
  return g;
}

function makeLoco() {
  const g = new THREE.Group();
  const L = COACH_LEN + 2;

  const under = new THREE.Mesh(new THREE.BoxGeometry(2.8, 0.5, L - 0.6), MAT.under);
  under.position.y = 0.95;
  g.add(under);

  const body = new THREE.Mesh(new THREE.BoxGeometry(3.0, 2.5, L - 5.5), MAT.body);
  body.position.set(0, 2.45, -1.4);
  body.castShadow = true;
  body.receiveShadow = true;
  g.add(body);

  const cab = new THREE.Mesh(new THREE.BoxGeometry(2.92, 2.35, 4.6), MAT.body);
  cab.position.set(0, 2.4, L / 2 - 2.6);
  cab.castShadow = true;
  g.add(cab);

  // yellow front panel, the way a loco reads head-on
  const nose = new THREE.Mesh(new THREE.BoxGeometry(2.88, 2.1, 0.55), MAT.front);
  nose.position.set(0, 2.3, L / 2 - 0.15);
  nose.castShadow = true;
  g.add(nose);

  for (const side of [-1, 1]) {
    const screen = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.95, 2.2), MAT.glass);
    screen.position.set(side * 1.46, 3.05, L / 2 - 2.4);
    g.add(screen);
    const sideWin = new THREE.Mesh(new THREE.BoxGeometry(2.94, 0.55, 1.2), MAT.glass);
    sideWin.position.set(0, 3.0, L / 2 - 0.9);
    g.add(sideWin);
  }
  const front = new THREE.Mesh(new THREE.BoxGeometry(2.3, 1.0, 0.12), MAT.glass);
  front.position.set(0, 3.12, L / 2 - 0.02);
  front.rotation.x = -0.22;
  g.add(front);

  const band = new THREE.Mesh(new THREE.BoxGeometry(3.02, 0.4, L - 1.2), MAT.band);
  band.position.set(0, 1.98, 0);
  g.add(band);

  const roofGeo = new THREE.CylinderGeometry(1.5, 1.5, L - 4.2, 18);
  roofGeo.rotateX(Math.PI / 2);
  roofGeo.scale(1, 0.34, 1);
  const roof = new THREE.Mesh(roofGeo, MAT.roof);
  roof.position.set(0, 3.62, -1.4);
  roof.castShadow = true;
  g.add(roof);

  for (const dz of [-L / 2 + 4.2, 2.6, L / 2 - 4.4]) {
    const b = makeBogie();
    b.position.z = dz;
    g.add(b);
  }

  for (const dx of [-0.95, 0.95]) {
    const m = new THREE.Mesh(GEO.lampbox, MAT.lamp);
    m.position.set(dx, 1.95, L / 2 + 0.02);
    g.add(m);
  }

  addPantograph(g, 3.85, -2);

  S.locoLen = L;
  return g;
}

function makeTrain() {
  const g = new THREE.Group();
  g.add(makeLoco());
  let z = S.locoLen / 2 + COACH_GAP;
  for (let i = 0; i < 4; i += 1) {
    const c = makeCoach(i === 0);
    c.position.z = -(z + COACH_LEN / 2);
    g.add(c);
    z += COACH_LEN + COACH_GAP;
  }
  S.trainLen = z + COACH_LEN / 2;
  // the API's point is the train's place on the line; centre the whole rake on
  // it, so the train stands on the platform rather than hanging off the front
  g.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(g);
  const centreZ = (box.min.z + box.max.z) / 2;
  g.children.forEach((c) => { c.position.z -= centreZ; });
  return g;
}

/* --------------------------------------------------------------- scenery */

function buildSky() {
  const c = document.createElement('canvas');
  c.width = 8; c.height = 256;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  g.addColorStop(0, '#2c7cc6');
  g.addColorStop(0.4, '#69aede');
  g.addColorStop(0.72, '#b6daf1');
  g.addColorStop(1, '#e4f0f8');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 8, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return new THREE.Mesh(
    new THREE.SphereGeometry(3000, 24, 16),
    new THREE.MeshBasicMaterial({ map: tex, side: THREE.BackSide, depthWrite: false, fog: false }),
  );
}

function buildWorld(track) {
  const world = new THREE.Group();
  const pts = track.points;
  const here = track.here;
  const r = rand(hash(`scenery-${Math.round(here.x / 300)}-${Math.round(here.z / 300)}`));

  const ground = new THREE.Mesh(new THREE.PlaneGeometry(4400, 4400), MAT.grass);
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(here.x, -0.05, here.z);
  ground.receiveShadow = true;
  world.add(ground);

  // a railway embankment: the ballast bed, wider and lower at its edges
  world.add(new THREE.Mesh(ribbon(offsetLine(pts, TRACK2 / 2), 6.6, 0.02), MAT.ballastEdge));
  const ballast = new THREE.Mesh(ribbon(offsetLine(pts, TRACK2 / 2), 5.6, 0.06), MAT.ballast);
  ballast.receiveShadow = true;
  world.add(ballast);

  const centres = [offsetLine(pts, 0), offsetLine(pts, TRACK2)];
  for (const centre of centres) {
    for (const side of [-1, 1]) {
      const railPts = offsetLine(centre, (side * GAUGE) / 2);
      const rail = new THREE.Mesh(ribbon(railPts, 0.075, 0.3), MAT.rail);
      rail.castShadow = true;
      world.add(rail);
    }
  }

  const sleeperEvery = 0.72;
  const perTrack = Math.floor(track.length / sleeperEvery);
  const sleepers = new THREE.InstancedMesh(
    new THREE.BoxGeometry(2.6, 0.18, 0.26), MAT.sleeper, Math.max(1, perTrack * 2),
  );
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  let si = 0;
  for (const centre of centres) {
    for (let i = 0; i < perTrack; i += 1) {
      const p = pointAt(centre, i * sleeperEvery);
      if (!p) break;
      q.setFromAxisAngle(up, Math.atan2(p.tx, p.tz));
      m4.compose(new THREE.Vector3(p.x, 0.12, p.z), q, new THREE.Vector3(1, 1, 1));
      sleepers.setMatrixAt(si, m4);
      si += 1;
    }
  }
  sleepers.count = si;
  sleepers.receiveShadow = true;
  world.add(sleepers);

  // catenary masts on the far side, thin so they do not clutter the view
  const mastEvery = 55;
  const nMast = Math.max(1, Math.floor(track.length / mastEvery));
  const poles = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.1, 0.15, 7.8, 6), MAT.mast, nMast);
  const arms = new THREE.InstancedMesh(new THREE.BoxGeometry(3.6, 0.1, 0.1), MAT.mast, nMast);
  for (let i = 0; i < nMast; i += 1) {
    const p = pointAt(pts, i * mastEvery + 26);
    if (!p) break;
    const nx = -p.tz; const nz = p.tx;
    m4.compose(new THREE.Vector3(p.x + nx * 6.6, 3.9, p.z + nz * 6.6), new THREE.Quaternion(), new THREE.Vector3(1, 1, 1));
    poles.setMatrixAt(i, m4);
    const qa = new THREE.Quaternion().setFromAxisAngle(up, Math.atan2(p.tx, p.tz) + Math.PI / 2);
    m4.compose(new THREE.Vector3(p.x + nx * 4.9, 7.5, p.z + nz * 4.9), qa, new THREE.Vector3(1, 1, 1));
    arms.setMatrixAt(i, m4);
  }
  poles.count = nMast; arms.count = nMast;
  world.add(poles); world.add(arms);

  // trees: a line along the corridor, clumps out in the fields
  const N = 900;
  const trunks = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.32, 0.46, 4.6, 6), MAT.trunk, N);
  const crowns = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(3.3, 1), MAT.leaf, N);
  const crowns2 = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(2.2, 1), MAT.leaf2, N);
  let tn = 0;
  for (let i = 0; i < N; i += 1) {
    const near = i < 260;
    const along = (r() - 0.5) * 2 * 1650;
    const p = pointAt(pts, track.hereDist + along);
    if (!p) continue;
    const side = r() < 0.5 ? -1 : 1;
    const off = near ? 26 + r() * 70 : 90 + Math.pow(r(), 1.3) * 950;
    const x = p.x - p.tz * side * off + (r() - 0.5) * 18;
    const z = p.z + p.tx * side * off + (r() - 0.5) * 18;
    const tall = r() < 0.28 ? 1.5 : 1;
    const sc = ((near ? 0.8 : 0.75) + r() * 0.85) * tall;
    m4.compose(new THREE.Vector3(x, 2.3 * sc, z), new THREE.Quaternion(), new THREE.Vector3(sc, sc, sc));
    trunks.setMatrixAt(i, m4);
    m4.compose(new THREE.Vector3(x, 5.8 * sc, z), new THREE.Quaternion(), new THREE.Vector3(sc * (tall > 1 ? 0.72 : 1.05), sc * (tall > 1 ? 1.25 : 0.95), sc * (tall > 1 ? 0.72 : 1.05)));
    crowns.setMatrixAt(i, m4);
    m4.compose(new THREE.Vector3(x + 1.1 * sc, 7.5 * sc, z - 0.7 * sc), new THREE.Quaternion(), new THREE.Vector3(sc * 0.95, sc * 0.95, sc * 0.95));
    crowns2.setMatrixAt(i, m4);
    tn += 1;
  }
  trunks.count = tn; crowns.count = tn; crowns2.count = tn;
  crowns.castShadow = true; crowns2.castShadow = true;
  world.add(trunks); world.add(crowns); world.add(crowns2);

  // a station wherever a stop falls inside the window
  for (const st of S.route.stops) {
    const p = latLonToM(st.lat, st.lon, S.anchor);
    const near = nearestOnTrack(pts, p);
    if (!near || near.d > 80) continue;
    if (Math.abs(near.dist - track.hereDist) > WINDOW_M * 0.9) continue;
    world.add(makeStation(near, st));
  }

  // distant hills, so the horizon is not a hard edge
  for (let i = 0; i < 16; i += 1) {
    const ang = (i / 16) * Math.PI * 2 + r() * 0.25;
    const rad = 1250 + r() * 900;
    const hill = new THREE.Mesh(
      new THREE.SphereGeometry(300 + r() * 280, 10, 6),
      new THREE.MeshStandardMaterial({ color: 0x7d9a6b, roughness: 1 }),
    );
    hill.scale.y = 0.16 + r() * 0.1;
    hill.position.set(here.x + Math.cos(ang) * rad, -24, here.z + Math.sin(ang) * rad);
    world.add(hill);
  }

  return world;
}

/* Platforms both sides of the pair of tracks, canopies on posts, a small
 * building behind one platform. Built along +Z, then turned to the track. */
function makeStation(near, stop) {
  const g = new THREE.Group();
  const ang = Math.atan2(near.tx, near.tz);
  g.position.set(near.x, 0, near.z);
  g.rotation.y = ang;

  const halfLen = 58;
  for (const side of [-1, 1]) {
    const x = side * (TRACK2 / 2 + 2.6);
    const plat = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.95, halfLen * 2), MAT.platform);
    plat.position.set(x, 0.48, 0);
    plat.castShadow = true;
    plat.receiveShadow = true;
    g.add(plat);

    // the yellow line along the platform edge
    const edge = new THREE.Mesh(new THREE.BoxGeometry(0.35, 0.04, halfLen * 2 - 2), MAT.platformEdge);
    edge.position.set(x - side * 1.95, 0.96, 0);
    g.add(edge);

    const roof = new THREE.Mesh(new THREE.BoxGeometry(4.8, 0.2, halfLen * 1.35), MAT.canopy);
    roof.position.set(x, 4.0, 0);
    roof.castShadow = true;
    g.add(roof);
    const fascia = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.55, halfLen * 1.35), MAT.canopy);
    fascia.position.set(x - side * 2.35, 3.8, 0);
    g.add(fascia);

    for (let k = -2; k <= 2; k += 1) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 3.4, 6), MAT.post);
      post.position.set(x, 2.6, k * 17);
      g.add(post);
    }
  }

  // building behind the far platform
  const bx = TRACK2 / 2 + 2.6 + 7.4;
  const house = new THREE.Mesh(new THREE.BoxGeometry(9, 4.4, 22), MAT.wall);
  house.position.set(bx, 2.2, -4);
  house.castShadow = true;
  house.receiveShadow = true;
  g.add(house);

  const roofA = new THREE.Mesh(new THREE.BoxGeometry(5.6, 0.26, 27), MAT.slate);
  roofA.position.set(bx - 2.1, 5.1, -4);
  roofA.rotation.z = 0.36;
  roofA.castShadow = true;
  g.add(roofA);
  const roofB = new THREE.Mesh(new THREE.BoxGeometry(5.6, 0.26, 27), MAT.slate);
  roofB.position.set(bx + 2.1, 5.1, -4);
  roofB.rotation.z = -0.36;
  roofB.castShadow = true;
  g.add(roofB);

  for (const dz of [-11, -4, 3]) {
    for (const dy of [1.7, 3.3]) {
      const win = new THREE.Mesh(new THREE.BoxGeometry(0.1, 1.0, 1.6), MAT.glass);
      win.position.set(bx - 4.5, dy, dz);
      g.add(win);
    }
  }
  const door = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.2, 1.4), MAT.dark);
  door.position.set(bx - 4.5, 1.2, 10);
  g.add(door);

  // a name board on the platform; the pin on the page does the naming
  const board = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.85, 3.6), MAT.band);
  board.position.set(-(TRACK2 / 2 + 2.6) + 1.9, 2.15, -30);
  g.add(board);

  return g;
}

/* ------------------------------------------------------------------ api */

const RailScene3D = {
  ready: false,

  init(canvas, onFrame) {
    S.canvas = canvas;
    S.onFrame = onFrame;
    S.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });

    if (new URLSearchParams(location.search).has('mirror')) {
      const m = document.createElement('canvas');
      m.id = 'sceneMirror';
      m.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
      canvas.parentNode.insertBefore(m, canvas.nextSibling);
      S.mirror = m;
      S.mirrorCtx = m.getContext('2d');
    }

    S.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
    S.renderer.outputColorSpace = THREE.SRGBColorSpace;
    S.renderer.shadowMap.enabled = true;
    S.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    S.scene = new THREE.Scene();
    S.scene.fog = new THREE.Fog(0xd6e7f2, 1000, 2900);
    S.clock = new THREE.Clock();

    S.camera = new THREE.PerspectiveCamera(42, 1, 0.6, 5000);

    S.hemi = new THREE.HemisphereLight(0xc6e2ff, 0x6f8b52, 1.05);
    S.scene.add(S.hemi);

    S.sun = new THREE.DirectionalLight(0xfff6e4, 2.4);
    S.sun.position.set(-170, 240, 170);
    S.sun.castShadow = true;
    S.sun.shadow.mapSize.set(2048, 2048);
    S.sun.shadow.camera.near = 40;
    S.sun.shadow.camera.far = 950;
    S.sun.shadow.camera.left = -170;
    S.sun.shadow.camera.right = 170;
    S.sun.shadow.camera.top = 170;
    S.sun.shadow.camera.bottom = -170;
    S.sun.shadow.bias = -0.0008;
    S.scene.add(S.sun);
    S.scene.add(S.sun.target);

    S.sky = buildSky();
    S.scene.add(S.sky);

    materials();
    MAT.grass.map = makeGroundTexture();
    MAT.grass.needsUpdate = true;
    sharedGeometry();

    this.resize();
    window.addEventListener('resize', () => this.resize());
    this.bindPointer(canvas);
    S.renderer.setAnimationLoop(() => this.tick());
    this.ready = true;
    return this;
  },

  resize() {
    if (!S.renderer || !S.canvas) return;
    const r = S.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width));
    const h = Math.max(1, Math.round(r.height));
    S.renderer.setSize(w, h, false);
    if (S.mirror) { S.mirror.width = w; S.mirror.height = h; }
    S.camera.aspect = w / h;
    S.camera.updateProjectionMatrix();
  },

  bindPointer(canvas) {
    canvas.addEventListener('pointerdown', (e) => {
      S.drag = { x: e.clientX, y: e.clientY, yaw: S.targetYaw, pitch: S.targetPitch };
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add('dragging');
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!S.drag) return;
      S.targetYaw = S.drag.yaw + (e.clientX - S.drag.x) * 0.005;
      S.targetPitch = Math.min(0.72, Math.max(0.06, S.drag.pitch - (e.clientY - S.drag.y) * 0.003));
    });
    const up = () => { S.drag = null; canvas.classList.remove('dragging'); };
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      S.targetDist = Math.min(420, Math.max(70, S.targetDist * (e.deltaY > 0 ? 1.08 : 0.92)));
    }, { passive: false });
  },

  setRoute(train) {
    const stops = train.stops
      .filter((s) => s.latitude != null && s.longitude != null)
      .map((s) => ({
        lat: s.latitude, lon: s.longitude, code: s.station_code, name: s.station_name,
        distance_km: s.distance_km,
      }));
    if (stops.length < 2) return;
    let lat0 = 0; let lon0 = 0;
    stops.forEach((s) => { lat0 += s.lat; lon0 += s.lon; });
    S.anchor = { lat0: lat0 / stops.length, lon0: lon0 / stops.length };
    S.route = { stops };
    S.position = null;
    if (!S.train) {
      S.train = makeTrain();
      S.scene.add(S.train);
    }
    if (S.world) { S.scene.remove(S.world); S.world = null; }
    S.built = false;
    S.trainPos = null;
    S.snapCam = true;
  },

  /* The API's answer. `status: at_station` means the timetable has the train
   * standing at a stop for its halt: the scene holds it there and does not
   * creep forward. */
  setTrain(position) {
    if (!S.route || !position || !position.leg) return;
    const stops = S.route.stops;
    const from = position.leg.from && position.leg.from.code;
    const to = position.leg.to && position.leg.to.code;
    let idx = stops.findIndex((s, i) => s.code === from && stops[i + 1] && stops[i + 1].code === to);
    if (idx < 0) idx = stops.findIndex((s) => s.code === from);
    if (idx < 0) idx = Math.max(0, Math.min(stops.length - 2, (position.leg.number || 1) - 1));

    const legChanged = !S.position || S.position.legIndex !== idx;
    const eta = position.next_station ? position.next_station.eta_minutes : 30;
    S.position = {
      legIndex: idx,
      fraction: Math.max(0, Math.min(1, position.leg.fraction || 0)),
      status: position.status,
      running: !!position.running,
    };
    if (legChanged || position.status === 'at_station') S.frac = S.position.fraction;
    S.legSeconds = Math.max(25, (eta || 30) * 60);
    this.rebuildIfNeeded(!!legChanged);
    this.tick();
  },

  setMode(mode) {
    if (mode === 'cab') { S.targetPitch = 0.1; S.targetDist = 45; } else { S.targetPitch = 0.34; S.targetDist = 132; S.targetYaw = 1.98; }
    S.snapCam = true;
    this.tick();
  },

  rebuildIfNeeded(force) {
    if (!S.route || !S.position) return;
    const stops = S.route.stops;
    const a = latLonToM(stops[S.position.legIndex].lat, stops[S.position.legIndex].lon, S.anchor);
    const b = latLonToM(stops[S.position.legIndex + 1].lat, stops[S.position.legIndex + 1].lon, S.anchor);
    const here = {
      x: a.x + (b.x - a.x) * S.position.fraction,
      z: a.z + (b.z - a.z) * S.position.fraction,
    };
    const moved = S.trainPos ? Math.hypot(here.x - S.trainPos.x, here.z - S.trainPos.z) : Infinity;
    if (!force && S.built && moved < RECENTRE_M) return;

    const track = localTrack(S.position);
    track.hereDist = track.points.reduce((best, p) => {
      const d = Math.hypot(p.x - track.here.x, p.z - track.here.z);
      return d < best.d ? { d, dist: p.d } : best;
    }, { d: Infinity, dist: 0 }).dist;
    S.track = track;
    S.legFrom = a;
    S.legTo = b;
    const nf = nearestOnTrack(track.points, a);
    const nt = nearestOnTrack(track.points, b);
    S.dFrom = nf ? nf.dist : 0;
    S.dTo = nt ? nt.dist : track.length;

    if (S.world) S.scene.remove(S.world);
    S.world = buildWorld(track);
    S.scene.add(S.world);
    S.built = true;
    S.trainPos = here;
    S.snapCam = true;
  },

  /* Where the train is, on the drawn track: the timetable's fraction along the
   * leg, read off the same polyline the rails are built from, so the train
   * follows the path instead of cutting the corner. */
  trainWorld() {
    if (!S.track || !S.track.points.length) return { x: 0, z: 0, tx: 0, tz: 1 };
    const f = S.frac;
    const d = S.dFrom + (S.dTo - S.dFrom) * f;
    const p = pointAt(S.track.points, d);
    return p ? { x: p.x, z: p.z, tx: p.tx, tz: p.tz } : { x: 0, z: 0, tx: 0, tz: 1 };
  },

  tick() {
    if (!S.renderer || !S.scene || !S.camera) return;
    const dt = Math.min(0.1, S.clock.getDelta());
    const k = S.snapCam ? 1 : 1 - Math.exp(-dt * 4);
    S.snapCam = false;

    S.yaw += (S.targetYaw - S.yaw) * k;
    S.pitch += (S.targetPitch - S.pitch) * k;
    S.dist += (S.targetDist - S.dist) * k;

    // the train moves only while the timetable has it running, and it stands
    // still at a stop for the halt the schedule gives
    if (S.position && S.position.running && S.position.status !== 'at_station') {
      S.frac = Math.min(1, S.frac + dt / S.legSeconds);
    }

    if (S.train && S.built) {
      const w = this.trainWorld();
      S.train.position.set(w.x, 0, w.z);
      S.train.rotation.y = Math.atan2(w.tx, w.tz);
      S.train.updateMatrixWorld(true);
    }

    if (S.train && S.built) {
      const base = S.train.position;
      const cp = Math.cos(S.pitch); const sp = Math.sin(S.pitch);
      const cy = Math.cos(S.yaw); const sy = Math.sin(S.yaw);
      const D = S.dist * Math.max(1, Math.min(1.16, 1.1 / Math.max(0.55, S.camera.aspect)));
      const camPos = S.train.localToWorld(new THREE.Vector3(sy * D * cp, D * sp, -cy * D * cp));
      S.camera.position.lerp(camPos, k);
      S.camera.lookAt(S.train.localToWorld(new THREE.Vector3(0, 4, -18)));
      S.sun.position.set(base.x - 170, 240, base.z + 170);
      S.sun.target.position.set(base.x, 0, base.z);
      S.sun.target.updateMatrixWorld();
      if (S.sky) S.sky.position.set(S.camera.position.x, 0, S.camera.position.z);
    }

    S.renderer.render(S.scene, S.camera);
    if (S.mirror && S.mirrorCtx) S.mirrorCtx.drawImage(S.canvas, 0, 0, S.mirror.width, S.mirror.height);

    if (S.onFrame && S.built && S.train) {
      const r = S.canvas.getBoundingClientRect();
      const proj = (x, y, z) => {
        const v = new THREE.Vector3(x, y, z).project(S.camera);
        return {
          x: (v.x * 0.5 + 0.5) * r.width,
          y: (-v.y * 0.5 + 0.5) * r.height,
          behind: v.z > 1,
          visible: v.z < 1 && v.x > -1.05 && v.x < 1.05 && v.y > -1.05 && v.y < 1.05,
        };
      };
      const t = this.trainWorld();
      const trainPt = proj(t.x, 6, t.z);
      let pin = null;
      if (S.nextStation) {
        pin = { ...proj(S.nextStation.x, 3, S.nextStation.z), name: S.nextStation.name };
      }
      S.onFrame({ train: trainPt, pin });
    }
  },

  /* the pin sits over the stop the train is heading for, in the same flat
   * projection the track is drawn in */
  setNextStation(stop) {
    if (!stop || !S.anchor || stop.lat == null || stop.lon == null) { S.nextStation = null; return; }
    const p = latLonToM(stop.lat, stop.lon, S.anchor);
    S.nextStation = { x: p.x, z: p.z, name: stop.name, code: stop.code };
  },
};

window.RailScene3D = RailScene3D;
