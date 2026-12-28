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
  yaw: 1.9, pitch: 0.34, dist: 104,
  targetYaw: 1.9, targetPitch: 0.34, targetDist: 104,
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
/* A route the dataset cannot place on the map (no coordinates at all, or a
 * single stop) still gets a site: a plain two-point line so the scene always
 * has ground, rails and somewhere to stand the train. */
const DEFAULT_SITE = { lat: 22.5, lon: 78.5 };

function syntheticStops(first) {
  const lat0 = first && first.lat != null ? first.lat : DEFAULT_SITE.lat;
  const lon0 = first && first.lon != null ? first.lon : DEFAULT_SITE.lon;
  return [
    { lat: lat0, lon: lon0, code: 'SITE-A', name: 'A', distance_km: 0 },
    { lat: lat0 + 0.0108, lon: lon0 + 0.0132, code: 'SITE-B', name: 'B', distance_km: 2 },
  ];
}

function localTrack(position) {
  const stops = S.route.geo;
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
  const uv = [];
  for (let i = 0; i < points.length; i += 1) {
    const v = points[i].d != null ? points[i].d / 12 : i / 6;
    uv.push(0, v, 1, v);
  }
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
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
  c.width = 1024; c.height = 1024;
  const ctx = c.getContext('2d');
  const r = rand(4411);
  ctx.fillStyle = '#7ba34d';
  ctx.fillRect(0, 0, 1024, 1024);

  // fields: rectangles of slightly different greens, each with a darker edge,
  // so the ground reads as farmland rather than one flat colour
  const greens = ['#83ac52', '#749b46', '#8cb65c', '#6c9340', '#7fa84e', '#94bd66', '#6f9a48'];
  for (let i = 0; i < 90; i += 1) {
    const w = 90 + r() * 260;
    const h = 70 + r() * 240;
    const x = r() * 1024;
    const y = r() * 1024;
    const rot = (r() - 0.5) * 0.5;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.fillStyle = greens[Math.floor(r() * greens.length)];
    ctx.globalAlpha = 0.8 + r() * 0.2;
    ctx.fillRect(-w / 2, -h / 2, w, h);
    ctx.globalAlpha = 0.5;
    ctx.strokeStyle = '#547a31';
    ctx.lineWidth = 3 + r() * 4;
    ctx.strokeRect(-w / 2, -h / 2, w, h);
    ctx.restore();
  }
  ctx.globalAlpha = 1;

  // fine grain: grass tone, not noise
  for (let i = 0; i < 5000; i += 1) {
    ctx.fillStyle = greens[Math.floor(r() * greens.length)];
    ctx.globalAlpha = 0.06 + r() * 0.16;
    const x = r() * 1024; const y = r() * 1024;
    const rad = 2 + r() * 12;
    ctx.beginPath();
    ctx.ellipse(x, y, rad, rad * (0.5 + r()), r() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2.4, 2.4);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

function makeBallastTexture() {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const ctx = c.getContext('2d');
  const r = rand(7717);
  ctx.fillStyle = '#8b877d';
  ctx.fillRect(0, 0, 256, 256);
  const stones = ['#9c9789', '#7d7a70', '#a8a294', '#6f6c63', '#b3ac9d', '#8f8b80'];
  for (let i = 0; i < 2200; i += 1) {
    ctx.fillStyle = stones[Math.floor(r() * stones.length)];
    ctx.globalAlpha = 0.5 + r() * 0.5;
    const x = r() * 256; const y = r() * 256;
    const w = 2 + r() * 5; const h = 2 + r() * 4;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(r() * Math.PI);
    ctx.beginPath();
    ctx.ellipse(0, 0, w, h, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  ctx.globalAlpha = 1;
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1.6, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function makeSkyTexture() {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 256;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  g.addColorStop(0, '#1a63b4');
  g.addColorStop(0.34, '#3d8fd0');
  g.addColorStop(0.52, '#69aede');
  g.addColorStop(0.62, '#9cc9e8');
  g.addColorStop(0.8, '#cbe2f1');
  g.addColorStop(1, '#e9f2f8');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 512, 256);
  // a soft sun glow, low in the sky
  // soft clouds, high and thin
  const cr = rand(5150);
  for (let i = 0; i < 26; i += 1) {
    const cx = cr() * 512;
    const cy = 20 + cr() * 70;
    const cw = 30 + cr() * 80;
    const chh = 6 + cr() * 14;
    const cg = ctx.createRadialGradient(cx, cy, 1, cx, cy, cw);
    cg.addColorStop(0, 'rgba(255,255,255,0.55)');
    cg.addColorStop(0.5, 'rgba(255,255,255,0.22)');
    cg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = cg;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(1, chh / cw);
    ctx.beginPath();
    ctx.arc(0, 0, cw, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  const sun = ctx.createRadialGradient(150, 96, 4, 150, 96, 120);
  sun.addColorStop(0, 'rgba(255,250,232,0.95)');
  sun.addColorStop(0.25, 'rgba(255,246,214,0.45)');
  sun.addColorStop(1, 'rgba(255,246,214,0)');
  ctx.fillStyle = sun;
  ctx.fillRect(0, 0, 512, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.mapping = THREE.EquirectangularReflectionMapping;
  return tex;
}

function materials() {
  MAT.body = new THREE.MeshStandardMaterial({ color: 0x27529b, roughness: 0.38, metalness: 0.25 });
  MAT.band = new THREE.MeshStandardMaterial({ color: 0xf7f5ee, roughness: 0.45, metalness: 0.1 });
  MAT.stripe = new THREE.MeshStandardMaterial({ color: 0xb4342f, roughness: 0.5 });
  MAT.roof = new THREE.MeshStandardMaterial({ color: 0xbfc6cc, roughness: 0.55, metalness: 0.35 });
  MAT.glass = new THREE.MeshStandardMaterial({ color: 0x14222e, roughness: 0.03, metalness: 0.95, envMapIntensity: 1.6 });
  MAT.under = new THREE.MeshStandardMaterial({ color: 0x24282d, roughness: 0.9 });
  MAT.dark = new THREE.MeshStandardMaterial({ color: 0x14171a, roughness: 0.9 });
  MAT.steel = new THREE.MeshStandardMaterial({ color: 0x9aa1a8, roughness: 0.35, metalness: 0.9 });
  MAT.wheel = new THREE.MeshStandardMaterial({ color: 0x33383d, roughness: 0.65, metalness: 0.55 });
  MAT.front = new THREE.MeshStandardMaterial({ color: 0xe8bf3c, roughness: 0.42, metalness: 0.2 });
  MAT.rail = new THREE.MeshStandardMaterial({ color: 0x9b9d9f, roughness: 0.28, metalness: 0.95 });
  MAT.ballast = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 });
  MAT.ballastEdge = new THREE.MeshStandardMaterial({ color: 0x8a8578, roughness: 1 });
  MAT.sleeper = new THREE.MeshStandardMaterial({ color: 0x5f544a, roughness: 1 });
  MAT.grass = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 });
  MAT.verge = new THREE.MeshStandardMaterial({ color: 0x6d9747, roughness: 1 });
  MAT.trunk = new THREE.MeshStandardMaterial({ color: 0x6a4c31, roughness: 1 });
  MAT.leaf = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95 });
  MAT.platform = new THREE.MeshStandardMaterial({ color: 0xb9b3a6, roughness: 0.92 });
  MAT.coping = new THREE.MeshStandardMaterial({ color: 0xd8d3c6, roughness: 0.9 });
  MAT.platformEdge = new THREE.MeshStandardMaterial({ color: 0xe4c94a, roughness: 0.85 });
  MAT.canopy = new THREE.MeshStandardMaterial({ color: 0xdcd6c8, roughness: 0.8 });
  MAT.canopyUnder = new THREE.MeshStandardMaterial({ color: 0xa8a294, roughness: 0.9 });
  MAT.post = new THREE.MeshStandardMaterial({ color: 0x4c545c, roughness: 0.55, metalness: 0.6 });
  MAT.wall = new THREE.MeshStandardMaterial({ color: 0xc9a07a, roughness: 0.92 });
  MAT.wallDark = new THREE.MeshStandardMaterial({ color: 0xa8835f, roughness: 0.92 });
  MAT.slate = new THREE.MeshStandardMaterial({ color: 0x8a5344, roughness: 0.9 });
  MAT.mast = new THREE.MeshStandardMaterial({ color: 0x565c63, roughness: 0.55, metalness: 0.55 });
  MAT.lamp = new THREE.MeshStandardMaterial({ color: 0xfff6d8, emissive: 0xffe9a8, emissiveIntensity: 0.6 });
  MAT.bridge = new THREE.MeshStandardMaterial({ color: 0x9aa2a9, roughness: 0.5, metalness: 0.6 });
  MAT.board = new THREE.MeshStandardMaterial({ color: 0xf2efe6, roughness: 0.7 });
  MAT.bench = new THREE.MeshStandardMaterial({ color: 0x8a6b4a, roughness: 0.9 });
}

function sharedGeometry() {
  GEO.body = new THREE.BoxGeometry(2.9, 2.45, COACH_LEN);
  GEO.band = new THREE.BoxGeometry(2.94, 0.62, COACH_LEN - 1.6);
  GEO.stripe = new THREE.BoxGeometry(2.95, 0.12, COACH_LEN - 1.6);
  GEO.window = new THREE.BoxGeometry(2.98, 0.6, 15.0);
  GEO.roof = new THREE.CylinderGeometry(1.46, 1.46, COACH_LEN, 20);
  GEO.roof.rotateX(Math.PI / 2);
  GEO.roof.scale(1, 0.34, 1);
  GEO.under = new THREE.BoxGeometry(2.7, 0.42, COACH_LEN - 0.8);
  GEO.door = new THREE.BoxGeometry(0.08, 1.9, 0.95);
  GEO.bogie = new THREE.BoxGeometry(2.3, 0.42, 3.1);
  GEO.wheel = new THREE.CylinderGeometry(0.46, 0.46, 0.13, 14);
  GEO.buffer = new THREE.CylinderGeometry(0.17, 0.17, 0.5, 8);
  GEO.lampbox = new THREE.BoxGeometry(0.4, 0.28, 0.1);
  GEO.pantoBase = new THREE.BoxGeometry(1.9, 0.1, 0.16);
  GEO.pantoArm = new THREE.BoxGeometry(0.08, 1.9, 0.08);
  GEO.pantoBar = new THREE.BoxGeometry(1.9, 0.06, 0.12);
  GEO.vent = new THREE.BoxGeometry(0.5, 0.16, 0.7);
}

function makeBogie() {
  const g = new THREE.Group();
  const frame = new THREE.Mesh(GEO.bogie, MAT.under);
  frame.position.y = 0.62;
  g.add(frame);
  const axle = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.16, 0.16), MAT.steel);
  axle.position.y = 0.46;
  g.add(axle);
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
  band.position.y = 3.16;
  g.add(band);

  const stripe = new THREE.Mesh(GEO.stripe, MAT.stripe);
  stripe.position.y = 2.82;
  g.add(stripe);

  for (const side of [-1, 1]) {
    const win = new THREE.Mesh(GEO.window, MAT.glass);
    win.position.set(side * 1.47, 3.16, 0);
    g.add(win);
    for (const dz of [-8.6, 8.6]) {
      const d = new THREE.Mesh(GEO.door, MAT.dark);
      d.position.set(side * 1.47, 2.35, dz);
      g.add(d);
      const dw = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.7, 0.7), MAT.glass);
      dw.position.set(side * 1.5, 3.0, dz);
      g.add(dw);
    }
  }

  const roof = new THREE.Mesh(GEO.roof, MAT.roof);
  roof.position.y = 3.6;
  roof.castShadow = true;
  g.add(roof);

  for (let i = -3; i <= 3; i += 1) {
    const v = new THREE.Mesh(GEO.vent, MAT.roof);
    v.position.set(0, 3.92, i * 2.6);
    g.add(v);
  }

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
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(3.03, 0.1, L - 1.2), MAT.stripe);
  stripe.position.set(0, 2.24, 0);
  g.add(stripe);

  const roofGeo = new THREE.CylinderGeometry(1.5, 1.5, L - 4.2, 20);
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

  // a grass verge either side of the corridor, then the ballast bed on top
  const verge = new THREE.Mesh(ribbon(offsetLine(pts, TRACK2 / 2), 11, 0.01), MAT.verge);
  verge.receiveShadow = true;
  world.add(verge);
  world.add(new THREE.Mesh(ribbon(offsetLine(pts, TRACK2 / 2), 6.4, 0.03), MAT.ballastEdge));
  const ballast = new THREE.Mesh(ribbon(offsetLine(pts, TRACK2 / 2), 5.5, 0.07), MAT.ballast);
  ballast.receiveShadow = true;
  world.add(ballast);

  const centres = [offsetLine(pts, 0), offsetLine(pts, TRACK2)];
  for (const centre of centres) {
    for (const side of [-1, 1]) {
      const railPts = offsetLine(centre, (side * GAUGE) / 2);
      const rail = new THREE.Mesh(ribbon(railPts, 0.08, 0.32), MAT.rail);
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
      m4.compose(new THREE.Vector3(p.x, 0.13, p.z), q, new THREE.Vector3(1, 1, 1));
      sleepers.setMatrixAt(si, m4);
      si += 1;
    }
  }
  sleepers.count = si;
  sleepers.receiveShadow = true;
  world.add(sleepers);

  // catenary masts and the wire they carry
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

  // trees in clusters, not an even sprinkle: a treeline along the corridor and
  // stands out in the fields
  const N = 1100;
  const trunkGeo = new THREE.CylinderGeometry(0.26, 0.42, 5.0, 6);
  const c1 = new THREE.IcosahedronGeometry(3.2, 1);
  const c2 = new THREE.IcosahedronGeometry(2.4, 1);
  const c3 = new THREE.IcosahedronGeometry(1.7, 1);
  const trunks = new THREE.InstancedMesh(trunkGeo, MAT.trunk, N);
  const crownsA = new THREE.InstancedMesh(c1, MAT.leaf, N);
  const crownsB = new THREE.InstancedMesh(c2, MAT.leaf, N);
  const crownsC = new THREE.InstancedMesh(c3, MAT.leaf, N);
  const greens = [0x40682c, 0x4e7d36, 0x5c8f3e, 0x6b9c48, 0x77a851, 0x3a5f28, 0x86b35c];
  const col = new THREE.Color();
  let tn = 0;
  // where the platforms are, so nothing is planted on top of one
  const stationPts = [];
  for (const st of S.route.stops) {
    if (st.lat == null || st.lon == null) continue;
    const near = nearestOnTrack(pts, latLonToM(st.lat, st.lon, S.anchor));
    if (near && near.d <= 80) stationPts.push(near);
  }
  const clearOfStation = (x, z) => !stationPts.some((s) => Math.hypot(x - s.x, z - s.z) < 62);
  const clusters = [];
  // the line of trees that follows a railway almost everywhere
  for (let i = 0; i < 26; i += 1) {
    clusters.push({
      along: -1600 + i * 128 + (r() - 0.5) * 60,
      side: r() < 0.5 ? -1 : 1,
      off: 18 + r() * 26,
      n: 4 + Math.floor(r() * 6),
      spread: 34,
    });
  }
  for (let i = 0; i < 34; i += 1) {
    clusters.push({
      along: (r() - 0.5) * 2 * 1650,
      side: r() < 0.5 ? -1 : 1,
      off: 30 + Math.pow(r(), 1.2) * 780,
      n: 6 + Math.floor(r() * 16),
      spread: 30 + r() * 70,
    });
  }
  for (const cl of clusters) {
    const base = pointAt(pts, track.hereDist + cl.along);
    if (!base) continue;
    for (let k = 0; k < cl.n && tn < N; k += 1) {
      const x = base.x - base.tz * cl.side * cl.off + (r() - 0.5) * cl.spread;
      const z = base.z + base.tx * cl.side * cl.off + (r() - 0.5) * cl.spread;
      if (!clearOfStation(x, z)) continue;
      const tall = r() < 0.25;
      const sc = (0.75 + r() * 0.8) * (tall ? 1.45 : 1);
      const green = col.setHex(greens[Math.floor(r() * greens.length)]);
      q.setFromAxisAngle(up, r() * Math.PI * 2);
      m4.compose(new THREE.Vector3(x, 2.4 * sc, z), q, new THREE.Vector3(sc, sc, sc));
      trunks.setMatrixAt(tn, m4);
      m4.compose(
        new THREE.Vector3(x, 6.0 * sc, z), q,
        new THREE.Vector3(sc * (tall ? 0.72 : 1.08), sc * (tall ? 1.2 : 0.92), sc * (tall ? 0.72 : 1.08)),
      );
      crownsA.setMatrixAt(tn, m4);
      crownsA.setColorAt(tn, green);
      m4.compose(
        new THREE.Vector3(x + 1.1 * sc, 7.7 * sc, z - 0.7 * sc), q,
        new THREE.Vector3(sc * 0.92, sc * 0.9, sc * 0.92),
      );
      crownsB.setMatrixAt(tn, m4);
      crownsB.setColorAt(tn, green.clone().offsetHSL(0, -0.04, 0.06));
      m4.compose(
        new THREE.Vector3(x - 1.4 * sc, 8.6 * sc, z + 0.5 * sc), q,
        new THREE.Vector3(sc * 0.7, sc * 0.7, sc * 0.7),
      );
      crownsC.setMatrixAt(tn, m4);
      crownsC.setColorAt(tn, green.clone().offsetHSL(0, 0.02, -0.05));
      tn += 1;
    }
  }
  for (const mesh of [trunks, crownsA, crownsB, crownsC]) { mesh.count = tn; world.add(mesh); }
  crownsA.castShadow = true; crownsB.castShadow = true; crownsC.castShadow = true;
  trunks.castShadow = true;

  // a station wherever a stop falls inside the window
  let si2 = 0;
  for (const st of S.route.stops) {
    if (st.lat == null || st.lon == null) continue;
    const near = stationPts[si2];
    si2 += 1;
    if (!near) continue;
    if (Math.abs(near.dist - track.hereDist) > WINDOW_M * 0.9) continue;
    world.add(makeStation(near, st));
  }

  // distant hills, so the horizon is not a hard edge
  for (let i = 0; i < 18; i += 1) {
    const ang = (i / 18) * Math.PI * 2 + r() * 0.22;
    const rad = 1750 + r() * 1100;
    const hill = new THREE.Mesh(
      new THREE.SphereGeometry(300 + r() * 300, 12, 7),
      new THREE.MeshStandardMaterial({ color: 0x7d9a6a, roughness: 1 }),
    );
    hill.scale.y = 0.1 + r() * 0.08;
    hill.position.set(here.x + Math.cos(ang) * rad, -26, here.z + Math.sin(ang) * rad);
    world.add(hill);
  }

  return world;
}

/* Platforms both sides of the pair of tracks: coping, yellow line, canopies on
 * posts, lamps, benches, name boards, a footbridge over both tracks and a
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

    // coping along the edge, and the yellow line behind it
    const cop = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.12, halfLen * 2), MAT.coping);
    cop.position.set(x - side * 1.75, 0.99, 0);
    g.add(cop);
    const edge = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.05, halfLen * 2 - 1), MAT.platformEdge);
    edge.position.set(x - side * 1.05, 1.02, 0);
    g.add(edge);

    // two canopies on posts, with a darker underside
    for (const cz of [-26, 22]) {
      const roof = new THREE.Mesh(new THREE.BoxGeometry(4.8, 0.22, 40), MAT.canopy);
      roof.position.set(x, 4.05, cz);
      roof.castShadow = true;
      g.add(roof);
      const under = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.06, 39), MAT.canopyUnder);
      under.position.set(x, 3.9, cz);
      g.add(under);
      for (const pz of [-14, 0, 14]) {
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 3.3, 6), MAT.post);
        post.position.set(x, 2.65, cz + pz);
        g.add(post);
      }
      const fascia = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.45, 40), MAT.canopy);
      fascia.position.set(x - side * 2.35, 3.86, cz);
      g.add(fascia);
    }

    // lamps, benches, name boards
    for (let k = -2; k <= 2; k += 1) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.09, 4.2, 6), MAT.post);
      post.position.set(x + side * 1.6, 3.05, k * 22 + 6);
      g.add(post);
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.16, 0.9), MAT.lamp);
      head.position.set(x + side * 1.6, 5.15, k * 22 + 6);
      g.add(head);
    }
    for (const bz of [-18, -2, 14]) {
      const seat = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.1, 1.7), MAT.bench);
      seat.position.set(x + side * 1.5, 1.42, bz);
      g.add(seat);
      const back = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.5, 1.7), MAT.bench);
      back.position.set(x + side * 1.8, 1.68, bz);
      g.add(back);
    }
    for (const bz of [-34, 8]) {
      const board = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.62, 3.2), MAT.board);
      board.position.set(x - side * 0.4, 2.25, bz);
      g.add(board);
      for (const lz of [-1.3, 1.3]) {
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1.3, 5), MAT.post);
        leg.position.set(x - side * 0.4, 1.6, bz + lz);
        g.add(leg);
      }
    }
  }

  // footbridge over both tracks
  const bridgeY = 7.2;
  const span = new THREE.Mesh(new THREE.BoxGeometry(17, 0.4, 3.4), MAT.bridge);
  span.position.set(TRACK2 / 2, bridgeY, 34);
  span.castShadow = true;
  g.add(span);
  for (const bx of [-(TRACK2 / 2 + 4.4), TRACK2 / 2 + 4.4]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(1.1, bridgeY, 1.4), MAT.bridge);
    leg.position.set(bx, bridgeY / 2, 34);
    leg.castShadow = true;
    g.add(leg);
  }
  for (const rz of [32.4, 35.6]) {
    const rail = new THREE.Mesh(new THREE.BoxGeometry(17, 1.0, 0.1), MAT.bridge);
    rail.position.set(TRACK2 / 2, bridgeY + 0.7, rz);
    g.add(rail);
  }

  // building behind the far platform
  const bx = TRACK2 / 2 + 2.6 + 9.4;
  const house = new THREE.Mesh(new THREE.BoxGeometry(7.6, 4.2, 20), MAT.wall);
  house.position.set(bx, 2.1, -6);
  house.castShadow = true;
  house.receiveShadow = true;
  g.add(house);

  const plinth = new THREE.Mesh(new THREE.BoxGeometry(8.2, 0.5, 20.6), MAT.wallDark);
  plinth.position.set(bx, 0.25, -6);
  g.add(plinth);

  const roofA = new THREE.Mesh(new THREE.BoxGeometry(4.9, 0.3, 21.2), MAT.slate);
  roofA.position.set(bx - 1.9, 4.9, -6);
  roofA.rotation.z = 0.34;
  roofA.castShadow = true;
  g.add(roofA);
  const roofB = new THREE.Mesh(new THREE.BoxGeometry(4.9, 0.3, 21.2), MAT.slate);
  roofB.position.set(bx + 1.9, 4.9, -6);
  roofB.rotation.z = -0.34;
  roofB.castShadow = true;
  g.add(roofB);

  for (const face of [-1, 1]) {
    for (const dz of [-6.4, -2.2, 2.2, 6.4]) {
      for (const dy of [1.7, 3.1]) {
        const win = new THREE.Mesh(new THREE.BoxGeometry(0.1, 1.0, 1.3), MAT.glass);
        win.position.set(bx + face * 3.84, dy, dz);
        g.add(win);
        const sill = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.1, 1.5), MAT.coping);
        sill.position.set(bx + face * 3.86, dy - 0.56, dz);
        g.add(sill);
      }
    }
  }
  for (const face of [-1, 1]) {
    const door = new THREE.Mesh(new THREE.BoxGeometry(0.12, 2.2, 1.4), MAT.dark);
    door.position.set(bx + face * 3.84, 1.2, 0);
    g.add(door);
  }
  const porch = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.18, 4.4), MAT.canopy);
  porch.position.set(bx - 4.4, 2.9, 0);
  g.add(porch);
  for (const px of [bx - 5.6]) {
    for (const pz of [-1.9, 1.9]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 2.9, 6), MAT.post);
      post.position.set(px, 1.45, pz);
      g.add(post);
    }
  }
  const board = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.7, 4.4), MAT.board);
  board.position.set(bx - 3.9, 3.6, 0);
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
    S.scene.fog = new THREE.Fog(0xcfe1ee, 700, 2600);
    S.clock = new THREE.Clock();

    S.camera = new THREE.PerspectiveCamera(42, 1, 0.6, 5000);

    S.hemi = new THREE.HemisphereLight(0xbfdcff, 0x5f7a46, 0.55);
    S.scene.add(S.hemi);

    S.sun = new THREE.DirectionalLight(0xfff1d6, 3.4);
    S.sun.position.set(-190, 150, 165);
    S.sun.castShadow = true;
    S.sun.shadow.mapSize.set(2048, 2048);
    S.sun.shadow.camera.near = 40;
    S.sun.shadow.camera.far = 950;
    S.sun.shadow.camera.left = -125;
    S.sun.shadow.camera.right = 125;
    S.sun.shadow.camera.top = 125;
    S.sun.shadow.camera.bottom = -125;
    S.sun.shadow.bias = -0.0008;
    S.sun.shadow.normalBias = 0.03;
    S.sun.shadow.camera.updateProjectionMatrix();
    S.scene.add(S.sun);
    S.scene.add(S.sun.target);

    const skyTex = makeSkyTexture();
    S.sky = new THREE.Mesh(
      new THREE.SphereGeometry(3000, 32, 20),
      new THREE.MeshBasicMaterial({ map: skyTex, side: THREE.BackSide, depthWrite: false, fog: false }),
    );
    S.scene.add(S.sky);

    // the same sky lights the glass and the metal, so reflections match the view
    // NOTE: no PMREM environment yet - testing whether it is what kills the
    // shadow pass under software GL
    S.scene.environment = null;

    materials();
    MAT.grass.map = makeGroundTexture();
    MAT.grass.needsUpdate = true;
    MAT.ballast.map = makeBallastTexture();
    MAT.ballast.needsUpdate = true;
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
      S.targetPitch = Math.min(0.72, Math.max(0.04, S.drag.pitch - (e.clientY - S.drag.y) * 0.003));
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
    // every stop is kept, in the timetable's order, so a leg number from the API
    // is the same index here. A stop the dataset has no coordinates for borrows
    // its neighbour's, which is only ever used to keep the line continuous.
    const stops = train.stops.map((s) => ({
      lat: s.latitude, lon: s.longitude, code: s.station_code, name: s.station_name,
      distance_km: s.distance_km,
    }));
    let last = null;
    for (const s of stops) {
      if (s.lat != null && s.lon != null) last = s;
      else if (last) { s.lat = last.lat; s.lon = last.lon; }
    }
    let next = null;
    for (let i = stops.length - 1; i >= 0; i -= 1) {
      const s = stops[i];
      if (s.lat != null && s.lon != null) next = s;
      else if (next) { s.lat = next.lat; s.lon = next.lon; }
    }
    // the geometry is the stops the dataset can actually place on the map; when
    // it cannot place them, the scene still gets a site rather than nothing
    const mappable = stops.length >= 2 && stops.every((s) => s.lat != null && s.lon != null);
    const geo = mappable ? stops : syntheticStops(stops[0]);
    // the anchor is moved to the train on every rebuild, so the scene never
    // works at country-scale coordinates: that keeps float precision (and with
    // it the shadow map) usable
    S.anchor = null;
    S.route = { stops, geo, mapped: mappable };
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
    if (!S.route) return;
    // not running at this time, or no position at all: stand the train at its
    // departure station and frame the route, rather than leaving the camera
    // wherever it happened to be
    if (!position || !position.leg || !position.position) { this.park(0); return; }
    const stops = S.route.geo;
    const from = position.leg.from && position.leg.from.code;
    const to = position.leg.to && position.leg.to.code;
    const byNumber = Math.max(0, Math.min(stops.length - 2, (position.leg.number || 1) - 1));
    let idx = byNumber;
    if (stops[byNumber].code !== from) {
      const byCode = stops.findIndex((s, i) => s.code === from && stops[i + 1] && stops[i + 1].code === to);
      if (byCode >= 0) idx = byCode;
    }

    const legChanged = !S.position || S.position.legIndex !== idx;
    const eta = position.next_station ? position.next_station.eta_minutes : 30;
    S.position = {
      legIndex: idx,
      fraction: Math.max(0, Math.min(1, position.leg.fraction || 0)),
      status: position.status,
      running: !!position.running,
    };
    if (legChanged || position.status === 'at_station') S.frac = S.position.fraction;
    // coming back from a parked frame, return to the normal running framing
    if (S.parkedView) { S.parkedView = false; S.targetDist = 104; S.targetPitch = 0.34; }
    S.legSeconds = Math.max(25, (eta || 30) * 60);
    this.rebuildIfNeeded(!!legChanged);
    this.tick();
  },

  /* The train is not running: hold it at a stop (its departure station by
   * default) with the scene built around that stop. */
  park(stopIndex) {
    const geo = S.route.geo;
    const i = Math.max(0, Math.min(geo.length - 1, stopIndex || 0));
    const legIndex = Math.max(0, Math.min(geo.length - 2, i));
    S.position = { legIndex, fraction: 0, status: 'parked', running: false };
    S.frac = 0;
    S.legSeconds = 3600;
    // a parked train is framed a little wider and higher, so the station and
    // the line either side of it are in view rather than one blocked close-up.
    // Only on the way in, so a zoom the viewer chose is left alone.
    if (!S.parkedView) { S.targetDist = 168; S.targetPitch = 0.42; }
    S.parkedView = true;
    this.rebuildIfNeeded(true);
    this.tick();
  },

  setMode(mode) {
    if (mode === 'cab') { S.targetPitch = 0.1; S.targetDist = 45; } else { S.targetPitch = 0.34; S.targetDist = 104; S.targetYaw = 1.9; }
    S.snapCam = true;
    this.tick();
  },

  rebuildIfNeeded(force) {
    if (!S.route || !S.position) return;
    const stops = S.route.geo;
    const A = stops[S.position.legIndex];
    const B = stops[S.position.legIndex + 1];
    const lat = A.lat + (B.lat - A.lat) * S.position.fraction;
    const lon = A.lon + (B.lon - A.lon) * S.position.fraction;
    const moved = S.anchor
      ? Math.hypot(
        (lon - S.anchor.lon0) * M_PER_DEG_LON * Math.cos((lat * Math.PI) / 180),
        (lat - S.anchor.lat0) * M_PER_DEG_LAT,
      )
      : Infinity;
    if (!force && S.built && moved < RECENTRE_M) return;

    S.anchor = { lat0: lat, lon0: lon };
    // the leg's two ends, in the frame where the train sits at the origin
    const a = latLonToM(A.lat, A.lon, S.anchor);
    const b = latLonToM(B.lat, B.lon, S.anchor);
    const here = { x: 0, z: 0 };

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
    // the next stop may sit beyond the built window, in which case the nearest
    // point on the track is its far end; the leg's own length is the honest cap
    const legLen = Math.hypot(b.x - a.x, b.z - a.z);
    S.dTo = nt ? Math.min(nt.dist, S.dFrom + legLen) : S.dFrom + legLen;
    S.legLen = Math.round(legLen);
    S.nfRaw = nf ? Math.round(nf.dist) : -1;
    S.ntRaw = nt ? Math.round(nt.dist) : -1;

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

    // safety net: with no site built there is nothing to frame, so the camera
    // sits at a plain default view instead of wherever it was left
    if (!S.built) {
      if (S.train) S.train.position.set(0, 0, 0);
      S.camera.position.lerp(new THREE.Vector3(0, 90, 190), k);
      S.camera.lookAt(0, 4, 0);
      S.renderer.render(S.scene, S.camera);
      return;
    }

    if (S.train && S.built) {
      const base = S.train.position;
      const portrait = S.camera.aspect < 0.85;
      // a phone frame is narrow, so it looks down a little more steeply from
      // slightly closer: the rake stays centred and nothing on the ground hides it
      const pitch = portrait ? Math.max(S.pitch, 0.47) : S.pitch;
      const cp = Math.cos(pitch); const sp = Math.sin(pitch);
      const cy = Math.cos(S.yaw); const sy = Math.sin(S.yaw);
      const D = S.dist * (portrait
        ? Math.max(1.1, Math.min(1.35, 0.55 / Math.max(0.42, S.camera.aspect)))
        : Math.max(1, Math.min(1.16, 1.1 / Math.max(0.55, S.camera.aspect))));
      const camPos = S.train.localToWorld(new THREE.Vector3(sy * D * cp, D * sp, -cy * D * cp));
      S.camera.position.lerp(camPos, k);
      // the rake is centred on the train's point on the line, so a phone frame
      // aims at that point and keeps the train in the middle of a narrow view
      const lookZ = portrait ? 0 : -8;
      S.camera.lookAt(S.train.localToWorld(new THREE.Vector3(0, 3.4, lookZ)));
      S.sun.position.set(base.x - 190, 150, base.z + 165);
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
      if (S.nextStation && S.anchor) {
        const p = latLonToM(S.nextStation.lat, S.nextStation.lon, S.anchor);
        pin = { ...proj(p.x, 3, p.z), name: S.nextStation.name };
      }
      S.onFrame({ train: trainPt, pin });
    }
  },

  /* the pin sits over the stop the train is heading for, in the same flat
   * projection the track is drawn in */
  setNextStation(stop) {
    if (!stop || stop.lat == null || stop.lon == null) { S.nextStation = null; return; }
    S.nextStation = { lat: stop.lat, lon: stop.lon, name: stop.name, code: stop.code };
  },
};

window.RailScene3D = RailScene3D;
