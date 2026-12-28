/* RailTrace 3D scene: a real train on a real track, in three.js.
 *
 * What is real and what is not, because this file draws a lot:
 *  - the route between two stations is the timetable's own straight line: the
 *    dataset has station coordinates and distances, nothing about the rails, so
 *    the track here is that line, with a small fillet where it turns at a stop.
 *  - where the train sits on that line is the timetable's, passed in from the
 *    API's position call. Nothing here invents movement.
 *  - the train itself is a model: a locomotive and four coaches with shells,
 *    windows, doors, roofs, bogies, wheels, buffers, a pantograph and a
 *    headlight. Its livery is generic and carries no operator's name or mark.
 *  - everything beside the line - ballast, sleepers, catenary masts, platforms,
 *    buildings - is scenery built for the scene, not surveyed.
 */

import * as THREE from './vendor/three/three.module.js';

const M_PER_DEG_LAT = 110574;
const M_PER_DEG_LON = 111320;

const WINDOW_M = 1250;        // how much track is built either side of the train
const RECENTRE_M = 260;       // rebuild the window once the train has moved this far
const GAUGE = 1.676;          // Indian broad gauge, metres
const COACH_LEN = 21.5;
const COACH_GAP = 1.1;

const S = {
  renderer: null, scene: null, camera: null,
  world: null,          // holds track, scenery; rebuilt as the train moves
  train: null,          // the train group, at the origin of its own frame
  clock: null,
  mode: 'chase',
  route: null,          // {stops:[{lat,lon,code,name}], dist:[]}
  anchor: null,         // {lat0, lon0} the geometry is expressed against
  trainPos: null,       // metres from anchor
  trainHeading: 0,
  position: null,
  built: false,
  yaw: 0.58, pitch: 0.25, dist: 104,
  targetYaw: 0.58, targetPitch: 0.25, targetDist: 104,
  night: false,
  canvas: null,
  onFrame: null,
  sun: null, headlight: null, hemi: null,
  shadowSize: 1024,
  frames: 0, fps: 0, lastFps: 0,
  dragging: null,
  stationMarks: [],
  ready: false,
};

/* ------------------------------------------------------------- geometry */

function latLonToM(lat, lon, anchor) {
  const kx = M_PER_DEG_LON * Math.cos((anchor.lat0 * Math.PI) / 180);
  return {
    x: (lon - anchor.lon0) * kx,
    z: -(lat - anchor.lat0) * M_PER_DEG_LAT,
  };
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

/* The line as a list of metres-long segments through the stops, with the turns
 * at stations eased so the track does not kink. Only the part within the window
 * is built. */
function localTrack(position) {
  const stops = S.route.stops;
  const legIdx = position.legIndex;
  const f = position.fraction;
  const a = stops[legIdx];
  const b = stops[legIdx + 1];
  const pa = latLonToM(a.lat, a.lon, S.anchor);
  const pb = latLonToM(b.lat, b.lon, S.anchor);
  const here = { x: pa.x + (pb.x - pa.x) * f, z: pa.z + (pb.z - pa.z) * f };

  const pts = [here];
  // forward
  let acc = 0;
  let prev = here;
  for (let i = legIdx; i + 1 < stops.length && acc < WINDOW_M; i += 1) {
    const from = i === legIdx ? here : latLonToM(stops[i].lat, stops[i].lon, S.anchor);
    const to = latLonToM(stops[i + 1].lat, stops[i + 1].lon, S.anchor);
    pts.push(to);
    acc += Math.hypot(to.x - from.x, to.z - from.z);
    prev = to;
  }
  // backward (walked forward, then reversed)
  const back = [here];
  acc = 0;
  for (let i = legIdx; i >= 0 && acc < WINDOW_M; i -= 1) {
    const to = i === legIdx ? here : latLonToM(stops[i].lat, stops[i].lon, S.anchor);
    const from = latLonToM(stops[i].lat, stops[i].lon, S.anchor);
    back.push(from);
    acc += Math.hypot(to.x - from.x, to.z - from.z);
  }
  back.reverse();
  const all = back.slice(0, -1).concat(pts);

  // ease the corners at stops, so a bend reads as a curve rather than a kink
  const eased = [all[0]];
  for (let i = 1; i + 1 < all.length; i += 1) {
    const p0 = all[i - 1]; const p1 = all[i]; const p2 = all[i + 1];
    const v1 = norm(p1.x - p0.x, p1.z - p0.z);
    const v2 = norm(p2.x - p1.x, p2.z - p1.z);
    const dot = v1.x * v2.x + v1.z * v2.z;
    const r = 90;
    const l1 = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    const l2 = Math.hypot(p2.x - p1.x, p2.z - p1.z);
    if (dot > 0.995 || l1 < 3 * r || l2 < 3 * r) { eased.push(p1); continue; }
    const s = { x: p1.x - v1.x * r, z: p1.z - v1.z * r };
    const e = { x: p1.x + v2.x * r, z: p1.z + v2.z * r };
    eased.push(s);
    for (let k = 1; k <= 6; k += 1) {
      const t = k / 7;
      const mt = 1 - t;
      eased.push({
        x: mt * mt * s.x + 2 * mt * t * p1.x + t * t * e.x,
        z: mt * mt * s.z + 2 * mt * t * p1.z + t * t * e.z,
      });
    }
    eased.push(e);
  }
  if (all.length > 1) eased.push(all[all.length - 1]);

  // resample to a fixed step, and keep the distance of each sample
  const step = 7;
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

function norm(x, z) {
  const l = Math.hypot(x, z) || 1;
  return { x: x / l, z: z / l };
}

/* A flat ribbon along the line, `half` metres either side, `y` metres up. */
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

/* --------------------------------------------------------------- models */

const MAT = {};

function materials() {
  MAT.body = new THREE.MeshStandardMaterial({ color: 0x1d3f8c, roughness: 0.42, metalness: 0.25 });
  MAT.band = new THREE.MeshStandardMaterial({ color: 0xe9e3d2, roughness: 0.5, metalness: 0.1 });
  MAT.roof = new THREE.MeshStandardMaterial({ color: 0xb9c1c9, roughness: 0.45, metalness: 0.55 });
  MAT.glass = new THREE.MeshStandardMaterial({ color: 0x0d1b26, roughness: 0.12, metalness: 0.85 });
  MAT.under = new THREE.MeshStandardMaterial({ color: 0x2a2f36, roughness: 0.8, metalness: 0.3 });
  MAT.dark = new THREE.MeshStandardMaterial({ color: 0x15181d, roughness: 0.9 });
  MAT.steel = new THREE.MeshStandardMaterial({ color: 0x8d949c, roughness: 0.35, metalness: 0.9 });
  MAT.wheel = new THREE.MeshStandardMaterial({ color: 0x3a3f45, roughness: 0.6, metalness: 0.7 });
  MAT.lamp = new THREE.MeshStandardMaterial({ color: 0xfff6d8, emissive: 0xfff0c0, emissiveIntensity: 1.6 });
  MAT.redlamp = new THREE.MeshStandardMaterial({ color: 0xff4a3d, emissive: 0xff2a1d, emissiveIntensity: 1.2 });
  MAT.rail = new THREE.MeshStandardMaterial({ color: 0x9aa4ad, roughness: 0.3, metalness: 0.95 });
  MAT.ballast = new THREE.MeshStandardMaterial({ color: 0x4a4f56, roughness: 1 });
  MAT.sleeper = new THREE.MeshStandardMaterial({ color: 0x4a4038, roughness: 0.95 });
  MAT.platform = new THREE.MeshStandardMaterial({ color: 0x5a5f66, roughness: 0.9 });
  MAT.mast = new THREE.MeshStandardMaterial({ color: 0x555b62, roughness: 0.6, metalness: 0.6 });
  MAT.wire = new THREE.MeshStandardMaterial({ color: 0x2b2f34, roughness: 0.7 });
  MAT.ground = new THREE.MeshStandardMaterial({ color: 0x232a33, roughness: 1 });
  MAT.building = new THREE.MeshStandardMaterial({ color: 0x2d3742, roughness: 0.85 });
  MAT.windowLit = new THREE.MeshStandardMaterial({ color: 0xffd9a0, emissive: 0xffc477, emissiveIntensity: 0.9 });
}

/* One coach: underframe, body, window band, doors, roof, bogies, wheels,
 * buffers. Built from shared geometries so five of them cost almost nothing. */
const GEO = {};

function sharedGeometry() {
  GEO.body = new THREE.BoxGeometry(2.9, 2.45, COACH_LEN);
  GEO.band = new THREE.BoxGeometry(2.94, 0.62, COACH_LEN - 1.2);
  GEO.window = new THREE.BoxGeometry(2.98, 0.52, 14.4);
  GEO.roof = new THREE.CylinderGeometry(1.42, 1.42, COACH_LEN, 14, 1, false, 0, Math.PI);
  GEO.under = new THREE.BoxGeometry(2.7, 0.42, COACH_LEN - 0.8);
  GEO.door = new THREE.BoxGeometry(0.08, 1.9, 0.95);
  GEO.bogie = new THREE.BoxGeometry(2.3, 0.42, 3.1);
  GEO.wheel = new THREE.CylinderGeometry(0.46, 0.46, 0.13, 12);
  GEO.buffer = new THREE.CylinderGeometry(0.17, 0.17, 0.5, 8);
  GEO.lamp = new THREE.SphereGeometry(0.19, 10, 8);
  GEO.lampbox = new THREE.BoxGeometry(0.42, 0.3, 0.1);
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

function makeCoach(withPanto) {
  const g = new THREE.Group();

  const under = new THREE.Mesh(GEO.under, MAT.under);
  under.position.y = 0.95;
  g.add(under);

  const body = new THREE.Mesh(GEO.body, MAT.body);
  body.position.y = 2.42;
  body.castShadow = true;
  g.add(body);

  const band = new THREE.Mesh(GEO.band, MAT.band);
  band.position.y = 3.0;
  g.add(band);

  for (const side of [-1, 1]) {
    const win = new THREE.Mesh(GEO.window, MAT.glass);
    win.position.set(side * 1.47, 3.05, 0);
    g.add(win);
    for (const dz of [-8.4, 8.4]) {
      const d = new THREE.Mesh(GEO.door, MAT.dark);
      d.position.set(side * 1.47, 2.35, dz);
      g.add(d);
    }
  }

  const roof = new THREE.Mesh(GEO.roof, MAT.roof);
  roof.rotation.z = Math.PI / 2;
  roof.rotation.y = Math.PI / 2;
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

  if (withPanto) {
    const base = new THREE.Mesh(GEO.pantoBase, MAT.steel);
    base.position.set(0, 3.78, -4);
    g.add(base);
    const a1 = new THREE.Mesh(GEO.pantoArm, MAT.steel);
    a1.position.set(0, 4.6, -3.4);
    a1.rotation.x = 0.5;
    g.add(a1);
    const a2 = new THREE.Mesh(GEO.pantoArm, MAT.steel);
    a2.position.set(0, 5.35, -4.6);
    a2.rotation.x = -0.5;
    g.add(a2);
    const bar = new THREE.Mesh(GEO.pantoBar, MAT.steel);
    bar.position.set(0, 5.85, -5.1);
    g.add(bar);
  }
  return g;
}

/* The locomotive: same frame, but with a cab, a nose, windscreens, marker
 * lamps and the headlight that actually lights the track. */
function makeLoco() {
  const g = new THREE.Group();
  const L = COACH_LEN + 2;

  const under = new THREE.Mesh(new THREE.BoxGeometry(2.8, 0.5, L - 0.6), MAT.under);
  under.position.y = 0.95;
  g.add(under);

  const body = new THREE.Mesh(new THREE.BoxGeometry(3.0, 2.5, L - 5.5), MAT.body);
  body.position.set(0, 2.45, -1.4);
  body.castShadow = true;
  g.add(body);

  // cab: a shorter, slightly narrower box at the front with a raked screen
  const cab = new THREE.Mesh(new THREE.BoxGeometry(2.92, 2.35, 4.6), MAT.body);
  cab.position.set(0, 2.4, L / 2 - 2.6);
  cab.castShadow = true;
  g.add(cab);

  const nose = new THREE.Mesh(new THREE.BoxGeometry(2.86, 1.5, 2.2), MAT.body);
  nose.position.set(0, 1.95, L / 2 - 0.5);
  nose.castShadow = true;
  g.add(nose);

  for (const side of [-1, 1]) {
    const screen = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.95, 2.2), MAT.glass);
    screen.position.set(side * 1.47, 3.05, L / 2 - 2.4);
    g.add(screen);
    const sideWin = new THREE.Mesh(new THREE.BoxGeometry(2.96, 0.55, 1.2), MAT.glass);
    sideWin.position.set(0, 3.0, L / 2 - 0.9);
    g.add(sideWin);
  }
  // windscreen across the front, raked back
  const front = new THREE.Mesh(new THREE.BoxGeometry(2.3, 1.0, 0.12), MAT.glass);
  front.position.set(0, 3.0, L / 2 - 0.06);
  front.rotation.x = -0.22;
  g.add(front);

  const band = new THREE.Mesh(new THREE.BoxGeometry(3.02, 0.42, L - 1.2), MAT.band);
  band.position.set(0, 2.0, 0);
  g.add(band);

  const roof = new THREE.Mesh(new THREE.CylinderGeometry(1.45, 1.45, L - 4.2, 14, 1, false, 0, Math.PI), MAT.roof);
  roof.rotation.z = Math.PI / 2;
  roof.rotation.y = Math.PI / 2;
  roof.position.set(0, 3.62, -1.4);
  roof.castShadow = true;
  g.add(roof);

  for (const dz of [-L / 2 + 4.2, 2.6, L / 2 - 4.4]) {
    const b = makeBogie();
    b.position.z = dz;
    g.add(b);
  }

  // headlight and marker lamps
  const lamp = new THREE.Mesh(GEO.lamp, MAT.lamp);
  lamp.position.set(0, 2.35, L / 2 + 0.02);
  g.add(lamp);
  for (const dx of [-0.95, 0.95]) {
    const m = new THREE.Mesh(GEO.lampbox, MAT.lamp);
    m.position.set(dx, 1.75, L / 2 + 0.02);
    g.add(m);
  }
  for (const dx of [-0.95, 0.95]) {
    const m = new THREE.Mesh(GEO.lampbox, MAT.redlamp);
    m.position.set(dx, 1.55, -L / 2 - 0.02);
    g.add(m);
  }

  // pantograph, this is an electric
  const base = new THREE.Mesh(GEO.pantoBase, MAT.steel);
  base.position.set(0, 3.82, -2);
  g.add(base);
  const a1 = new THREE.Mesh(GEO.pantoArm, MAT.steel);
  a1.position.set(0, 4.7, -1.4);
  a1.rotation.x = 0.55;
  g.add(a1);
  const a2 = new THREE.Mesh(GEO.pantoArm, MAT.steel);
  a2.position.set(0, 5.5, -2.6);
  a2.rotation.x = -0.55;
  g.add(a2);
  const bar = new THREE.Mesh(GEO.pantoBar, MAT.steel);
  bar.position.set(0, 6.05, -3.1);
  g.add(bar);

  const head = new THREE.SpotLight(0xfff3d0, 0, 260, 0.42, 0.45, 1.1);
  head.position.set(0, 2.35, L / 2 + 0.2);
  head.target.position.set(0, 0, L / 2 + 60);
  g.add(head);
  g.add(head.target);
  S.headlight = head;
  S.locoLen = L;

  return g;
}

function makeTrain() {
  const g = new THREE.Group();
  const loco = makeLoco();
  g.add(loco);
  let z = S.locoLen / 2 + COACH_GAP;
  for (let i = 0; i < 4; i += 1) {
    const c = makeCoach(i === 0);
    c.position.z = -(z + COACH_LEN / 2);
    g.add(c);
    z += COACH_LEN + COACH_GAP;
  }
  S.trainLen = z + COACH_LEN / 2;
  return g;
}

/* --------------------------------------------------------------- scenery */

function buildWorld(track) {
  const world = new THREE.Group();
  const pts = track.points;

  // ground
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(3400, 3400), MAT.ground);
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(track.here.x, -0.35, track.here.z);
  ground.receiveShadow = true;
  world.add(ground);

  // ballast and rails
  const ballast = new THREE.Mesh(ribbon(pts, 4.2, 0.0), MAT.ballast);
  ballast.receiveShadow = true;
  world.add(ballast);
  for (const side of [-1, 1]) {
    const railPts = offsetLine(pts, (side * GAUGE) / 2);
    const rail = new THREE.Mesh(ribbon(railPts, 0.075, 0.26), MAT.rail);
    world.add(rail);
  }

  // sleepers, instanced
  const sleeperEvery = 0.75;
  const nSleep = Math.floor(track.length / sleeperEvery);
  const sleepers = new THREE.InstancedMesh(
    new THREE.BoxGeometry(2.7, 0.16, 0.26), MAT.sleeper, Math.max(1, nSleep));
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < nSleep; i += 1) {
    const p = pointAt(pts, i * sleeperEvery);
    if (!p) break;
    q.setFromAxisAngle(up, Math.atan2(p.tx, p.tz));
    m4.compose(new THREE.Vector3(p.x, 0.1, p.z), q, new THREE.Vector3(1, 1, 1));
    sleepers.setMatrixAt(i, m4);
  }
  sleepers.count = nSleep;
  world.add(sleepers);

  // catenary masts every 45 m, alternating sides, with a contact wire
  const mastEvery = 45;
  const nMast = Math.floor(track.length / mastEvery);
  const poleGeo = new THREE.CylinderGeometry(0.11, 0.15, 8.4, 6);
  const armGeo = new THREE.BoxGeometry(3.6, 0.1, 0.12);
  const poles = new THREE.InstancedMesh(poleGeo, MAT.mast, Math.max(1, nMast));
  const arms = new THREE.InstancedMesh(armGeo, MAT.mast, Math.max(1, nMast));
  for (let i = 0; i < nMast; i += 1) {
    const p = pointAt(pts, i * mastEvery + 20);
    if (!p) break;
    const side = i % 2 === 0 ? 1 : -1;
    const nx = -p.tz * side; const nz = p.tx * side;
    q.setFromAxisAngle(up, 0);
    m4.compose(new THREE.Vector3(p.x + nx * 4.6, 4.2, p.z + nz * 4.6), q, new THREE.Vector3(1, 1, 1));
    poles.setMatrixAt(i, m4);
    const qa = new THREE.Quaternion().setFromAxisAngle(up, Math.atan2(p.tx, p.tz) + Math.PI / 2);
    m4.compose(new THREE.Vector3(p.x + nx * 2.9, 8.1, p.z + nz * 2.9), qa, new THREE.Vector3(1, 1, 1));
    arms.setMatrixAt(i, m4);
  }
  poles.count = nMast; arms.count = nMast;
  world.add(poles); world.add(arms);

  const wirePts = pts.map((p) => new THREE.Vector3(p.x, 6.9, p.z));
  if (wirePts.length > 1) {
    const wireGeo = new THREE.BufferGeometry().setFromPoints(wirePts);
    world.add(new THREE.Line(wireGeo, new THREE.LineBasicMaterial({ color: 0x30363d })));
  }

  // platforms at the stops that fall inside the window
  for (const st of S.route.stops) {
    const p = latLonToM(st.lat, st.lon, S.anchor);
    const near = nearestOnTrack(pts, p);
    if (!near || near.d > 40) continue;
    if (Math.abs(near.dist - track.hereDist) > WINDOW_M) continue;
    const plat = new THREE.Mesh(new THREE.BoxGeometry(5.4, 0.9, 190), MAT.platform);
    plat.position.set(near.x - near.nx * 5.6, 0.45, near.z - near.nz * 5.6);
    plat.rotation.y = Math.atan2(near.tx, near.tz);
    plat.receiveShadow = true;
    world.add(plat);
    const shelter = new THREE.Mesh(new THREE.BoxGeometry(4.2, 0.25, 42), MAT.roof);
    shelter.position.set(near.x - near.nx * 5.6, 3.4, near.z - near.nz * 5.6);
    shelter.rotation.y = Math.atan2(near.tx, near.tz);
    world.add(shelter);
    S.stationMarks.push({ code: st.code, name: st.name, x: near.x, z: near.z });
  }

  // buildings: two instanced meshes, deterministic from position
  const r = rand(hash(`bld-${Math.round(track.here.x / 100)}-${Math.round(track.here.z / 100)}`));
  const N = 240;
  const blocks = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), MAT.building, N);
  const lit = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), MAT.windowLit, Math.floor(N / 3));
  let li = 0;
  for (let i = 0; i < N; i += 1) {
    const along = (r() - 0.5) * 2 * WINDOW_M;
    const p = pointAt(pts, track.hereDist + along);
    if (!p) continue;
    const side = r() < 0.5 ? -1 : 1;
    const off = 55 + Math.pow(r(), 1.5) * 460;
    const w = 12 + r() * 30;
    const h = 10 + Math.pow(r(), 2.2) * 90;
    const dp = 12 + r() * 30;
    const x = p.x - p.tz * side * off;
    const z = p.z + p.tx * side * off;
    m4.compose(
      new THREE.Vector3(x, h / 2, z),
      new THREE.Quaternion().setFromAxisAngle(up, Math.atan2(p.tx, p.tz) + r() * 0.6),
      new THREE.Vector3(w, h, dp),
    );
    blocks.setMatrixAt(i, m4);
    if (li < lit.count && h > 40 && r() < 0.5) {
      m4.compose(
        new THREE.Vector3(x, h * 0.62, z),
        new THREE.Quaternion(),
        new THREE.Vector3(w * 0.55, h * 0.22, dp * 0.55),
      );
      lit.setMatrixAt(li, m4);
      li += 1;
    }
  }
  blocks.count = N;
  lit.count = li;
  world.add(blocks); world.add(lit);

  return world;
}

function offsetLine(pts, off) {
  return pts.map((p, i) => {
    const q = pts[Math.min(pts.length - 1, i + 1)];
    const o = pts[Math.max(0, i - 1)];
    const t = norm(q.x - o.x, q.z - o.z);
    return { x: p.x - t.z * off, z: p.z + t.x * off };
  });
}

function pointAt(pts, d) {
  if (!pts.length) return null;
  let lo = 0; let hi = pts.length - 1;
  if (d <= 0) {
    const q = pts[Math.min(1, pts.length - 1)];
    const t = norm(q.x - pts[0].x, q.z - pts[0].z);
    return { x: pts[0].x, z: pts[0].z, tx: t.x, tz: t.z };
  }
  if (d >= pts[hi].d) {
    const p = pts[hi]; const o = pts[Math.max(0, hi - 1)];
    const t = norm(p.x - o.x, p.z - o.z);
    return { x: p.x, z: p.z, tx: t.x, tz: t.z };
  }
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
      best = { d, dist: q.d, x: q.x, z: q.z, tx: t.x, tz: t.z, nx: -t.z, nz: t.x };
    }
  }
  return best;
}

/* ------------------------------------------------------------------ api */

const RailScene3D = {
  ready: false,

  init(canvas, onFrame) {
    S.canvas = canvas;
    S.onFrame = onFrame;
    S.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });

    // Some headless and remote-desktop setups will not composite a WebGL
    // canvas into a page capture. `?mirror=1` keeps a 2D copy of the frame on
    // top of it, which those captures do pick up; it is off by default.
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
    S.scene.background = new THREE.Color(0x0a1523);
    S.scene.fog = new THREE.Fog(0x0a1523, 700, 2400);

    S.camera = new THREE.PerspectiveCamera(46, 1, 0.5, 4000);
    S.clock = new THREE.Clock();

    S.hemi = new THREE.HemisphereLight(0xa8ccff, 0x1b222a, 0.95);
    S.scene.add(S.hemi);

    S.sun = new THREE.DirectionalLight(0xffeed2, 2.9);
    S.sun.position.set(-140, 220, 160);
    S.sun.castShadow = true;
    S.sun.shadow.mapSize.set(1024, 1024);
    S.sun.shadow.camera.near = 20;
    S.sun.shadow.camera.far = 700;
    S.sun.shadow.camera.left = -110;
    S.sun.shadow.camera.right = 110;
    S.sun.shadow.camera.top = 110;
    S.sun.shadow.camera.bottom = -110;
    S.sun.shadow.bias = -0.0012;
    S.scene.add(S.sun);
    S.scene.add(S.sun.target);

    materials();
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
    let down = null;
    canvas.addEventListener('pointerdown', (e) => {
      down = { x: e.clientX, y: e.clientY, yaw: S.targetYaw, pitch: S.targetPitch };
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add('dragging');
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!down) return;
      S.targetYaw = down.yaw + (e.clientX - down.x) * 0.006;
      S.targetPitch = Math.min(0.9, Math.max(0.02, down.pitch + (e.clientY - down.y) * 0.004));
    });
    const up = () => { down = null; canvas.classList.remove('dragging'); };
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      S.targetDist = Math.min(220, Math.max(18, S.targetDist * (e.deltaY > 0 ? 1.1 : 0.9)));
    }, { passive: false });
  },

  /* route: the train's stops, in order, with coordinates */
  setRoute(train) {
    const stops = train.stops
      .filter((s) => s.latitude != null && s.longitude != null)
      .map((s) => ({
        lat: s.latitude, lon: s.longitude, code: s.station_code, name: s.station_name,
        distance_km: s.distance_km,
      }));
    let lat0 = 0; let lon0 = 0;
    stops.forEach((s) => { lat0 += s.lat; lon0 += s.lon; });
    S.anchor = { lat0: lat0 / stops.length, lon0: lon0 / stops.length };
    S.route = { stops };
    S.trainPos = null;
    if (!S.train) {
      S.train = makeTrain();
      S.scene.add(S.train);
    }
    if (S.world) { S.scene.remove(S.world); S.world = null; }
    S.built = false;
    S.stationMarks = [];
  },

  /* position: the API's answer. Nothing is invented here. */
  setTrain(position) {
    if (!S.route || !position || !position.leg) return;
    const stops = S.route.stops;
    const from = position.leg.from.code;
    const to = position.leg.to.code;
    let idx = stops.findIndex((s, i) => s.code === from && stops[i + 1] && stops[i + 1].code === to);
    if (idx < 0) idx = Math.max(0, Math.min(stops.length - 2, (position.leg.number || 1) - 1));
    const legChanged = S.position && S.position.legIndex !== idx;
    S.position = {
      legIndex: idx,
      fraction: Math.max(0, Math.min(1, position.leg.fraction || 0)),
      running: !!position.running,
      live: !!position.live,
    };
    this.rebuildIfNeeded(!!legChanged);
    this.tick();                       // draw now, do not wait for the loop
  },

  setMode(mode) {
    if (mode === 'cab' || mode === 'chase' || mode === 'flyby') {
      S.mode = mode;
      if (mode === 'cab') { S.targetPitch = 0.05; S.targetDist = 26; }
      if (mode === 'chase') { S.targetPitch = 0.25; S.targetDist = 104; S.targetYaw = 0.58; }
      if (mode === 'flyby') { S.targetPitch = 0.36; S.targetDist = 260; S.targetYaw = 1.2; }
      S.yaw = S.targetYaw; S.pitch = S.targetPitch; S.dist = S.targetDist;
      S.snapCam = true;
      this.tick();
    } else if (mode === 'night') {
      this.setNight(!S.night);
    }
  },

  setNight(on) {
    S.night = on;
    S.scene.background = new THREE.Color(on ? 0x05080f : 0x0a1523);
    S.scene.fog.color = new THREE.Color(on ? 0x05080f : 0x0a1523);
    S.sun.intensity = on ? 0.22 : 2.9;
    S.sun.color = new THREE.Color(on ? 0x5f7fb5 : 0xffe9c8);
    S.hemi.intensity = on ? 0.22 : 0.95;
    if (S.headlight) S.headlight.intensity = on ? 7 : 0;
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
    S.trainPos = here;
    if (!force && S.built && moved < RECENTRE_M) return;

    const track = localTrack(S.position);
    track.hereDist = track.points.reduce((best, p) => {
      const d = Math.hypot(p.x - track.here.x, p.z - track.here.z);
      return d < best.d ? { d, dist: p.d } : best;
    }, { d: Infinity, dist: 0 }).dist;
    S.track = track;

    if (S.world) {
      S.scene.remove(S.world);
      S.world.traverse((o) => { if (o.geometry && o.geometry.dispose && o.userData.own) o.geometry.dispose(); });
    }
    S.stationMarks = [];
    S.world = buildWorld(track);
    S.scene.add(S.world);
    S.built = true;

    // the train sits at the origin of its own frame
    const p = pointAt(track.points, track.hereDist);
    if (p) {
      S.train.position.set(p.x, 0, p.z);
      S.train.rotation.y = Math.atan2(p.tx, p.tz);
      S.train.updateMatrixWorld(true);
    }
    S.snapCam = true;
  },

  tick() {
    if (!S.renderer || !S.scene || !S.camera) return;
    const dt = Math.min(0.1, S.clock.getDelta());

    // camera easing; the first frames snap, so a still screenshot is framed
    const k = (S.frames < 3 || S.snapCam) ? 1 : 1 - Math.exp(-dt * 6);
    S.snapCam = false;
    S.yaw += (S.targetYaw - S.yaw) * k;
    S.pitch += (S.targetPitch - S.pitch) * k;
    S.dist += (S.targetDist - S.dist) * k;

    if (S.train) {
      const base = S.train.position;
      const locoFront = S.locoLen ? S.locoLen / 2 : 11;
      const look = new THREE.Vector3(base.x, 2.6, base.z);
      let camPos;
      if (S.mode === 'cab') {
        camPos = S.train.localToWorld(new THREE.Vector3(0, 4.4, locoFront + 0.4));
        const ahead = S.train.localToWorld(new THREE.Vector3(0, 3.4, locoFront + 120));
        S.camera.position.lerp(camPos, k);
        look.copy(ahead);
      } else {
        // orbit in the train's own frame: yaw 0 is straight behind it
        const cy = Math.cos(S.yaw); const sy = Math.sin(S.yaw);
        const cp = Math.cos(S.pitch); const sp = Math.sin(S.pitch);
        const cz = -(S.trainLen || 90) / 2;
        // portrait screens need the camera further back or the train is cropped
        const D = S.dist * Math.max(1, Math.min(2.6, 1.4 / Math.max(0.4, S.camera.aspect)));
        camPos = S.train.localToWorld(new THREE.Vector3(
          sy * D * cp,
          3 + D * sp,
          cz - cy * D * cp,
        ));
        look.copy(S.train.localToWorld(new THREE.Vector3(0, 3.0, cz)));
        S.camera.position.lerp(camPos, k);
      }
      S.camera.lookAt(look);
      S.sun.position.set(base.x - 140, 220, base.z + 160);
      S.sun.target.position.set(base.x, 0, base.z);
      S.sun.target.updateMatrixWorld();
    }

    // keep the window around the train
    this.rebuildIfNeeded(false);

    S.renderer.render(S.scene, S.camera);
    if (S.mirror && S.mirrorCtx) {
      S.mirrorCtx.drawImage(S.canvas, 0, 0, S.mirror.width, S.mirror.height);
    }
    S.frames += 1;

    // where the train is on screen, for the label
    if (S.onFrame && S.train) {
      const v = new THREE.Vector3(0, 8.5, 0).project(S.camera);
      const r = S.canvas.getBoundingClientRect();
      S.onFrame({
        x: (v.x * 0.5 + 0.5) * r.width,
        y: (-v.y * 0.5 + 0.5) * r.height,
        visible: v.z < 1 && Math.abs(v.x) < 1.1 && Math.abs(v.y) < 1.1,
      });
    }
  },
};

window.RailScene3D = RailScene3D;
