/* RailTrace UI.
 *
 * Everything numeric on this page comes from the API: the route and timings from
 * GET /trains/{number}, the position, next station and ETAs from
 * GET /trains/{number}/position, the departures board from GET /stations/{code},
 * and the dataset facts from GET /meta. The page never invents a number.
 *
 * The one thing the page computes itself is the scheduled average speed of a
 * leg: the timetable's own distance over the timetable's own time. That is
 * arithmetic on two published columns, and it is labelled "scheduled" wherever
 * it appears.
 *
 * There is no live feed. The 3D scene is a stylized drawing of the route the
 * timetable describes: station coordinates are real, the buildings are scenery
 * drawn for the scene, and the vertical scale is exaggerated so they read at
 * route scale. It says so on screen.
 */

/* Only used if GET /meta cannot be read. It names no dataset on purpose: the
 * page prints whatever attribution the API it is talking to actually serves,
 * so the same build can sit on the 2017 snapshot or on a newer book. */
const ATTRIBUTION_FALLBACK =
  'The dataset attribution is served by GET /meta and could not be read just now. '
  + 'This is an unofficial project, not endorsed by the data provider.';

const $ = (id) => document.getElementById(id);

const state = {
  train: null,          // TrainDetail from /trains/{n}
  position: null,       // /trains/{n}/position, or the Follow me equivalent
  delay: 0,
  freeze: false,
  board: { tab: 'dep', code: null, name: null, trains: [] },
  searchSeq: 0,
  timer: null,
  map: null,            // Leaflet, created lazily
  layers: {},
  lastFetch: 0,
};

/* ------------------------------------------------------------- follow me */

/* The visitor's own location is the only live signal this page can honestly
 * have: if you are on the train, your phone is on the train. It is used here
 * and nowhere else. Nothing in this block puts a coordinate, a distance or
 * anything derived from a fix into a URL, a fetch body, a storage API or a log
 * line; the scheduled position calls keep carrying only the clock and delay.
 */

const LIVE_NEAR_KM = 5;            // within a few km of the line, the fix is the train
const LIVE_MAX_ACCURACY_M = 1500;  // vaguer than this and it cannot place a train on a line
const LIVE_STALE_MS = 45000;       // older than this and it is not a live position any more
const LIVE_WAIT_MS = 25000;        // no fix at all this long after switching on: say so

const live = {
  on: false,
  watchId: null,
  fix: null,        // { lat, lon, accuracy, t } - the last fix from this device
  error: '',        // 'denied' | 'unavailable' | 'timeout'
  askedAt: 0,
  painted: '',      // the note currently in the DOM, so it is not rewritten every second
};

const LIVE_TEXT = {
  off: 'The position is scheduled: it comes from the timetable and the clock. If you are on '
     + 'the train, switch Follow me on and this device\u2019s own location becomes the train\u2019s position.',
  asking: 'Waiting for this device\u2019s location. Your browser will ask for permission; the answer '
        + 'only ever reaches this page.',
  no_train: 'Follow me is on. Pick a train and this device\u2019s position is matched to its route.',
  no_route: 'This train has no mapped route, so a position cannot be placed on it. Showing the '
          + 'scheduled position.',
  live: 'Live from this device. The position is this device\u2019s own location, matched to the '
      + 'route, so it is not from Indian Railways and it is not the timetable. The location never '
      + 'leaves this browser tab: no request carries it, and nothing about it is stored.',
  off_route: 'This device is too far from the route, so its location is not used and the train '
           + 'stays where the timetable puts it.',
  stale: 'The last location from this device is too old to place the train, so the scheduled '
       + 'position is showing instead.',
  weak: 'This device reports a location too vague to place a train on a line, so the scheduled '
      + 'position is showing instead.',
  denied: 'Location permission was denied, so Follow me cannot work. Nothing else on the page '
        + 'depends on it: the scheduled position is unaffected.',
  unavailable: 'This browser will not give a location here. It needs https, or localhost, and a '
             + 'browser with location support. The scheduled position is unaffected.',
  timeout: 'This device has not produced a location yet, so the scheduled position is showing. '
         + 'Indoors a fix can take a while, or never arrive.',
};

const BADGE = {
  off: ['scheduled', 'sched'], asking: ['asking device', 'wait'], no_train: ['no train', 'sched'],
  no_route: ['no route', 'warn'], live: ['live \u00b7 this device', 'live'],
  off_route: ['off route', 'warn'], stale: ['stale fix', 'warn'], weak: ['weak fix', 'warn'],
  denied: ['permission denied', 'warn'], unavailable: ['no location here', 'warn'],
  timeout: ['no fix yet', 'warn'],
};

const rad = (d) => (d * Math.PI) / 180;
const round1 = (n) => Math.round(n * 10) / 10;

function placedStops() {
  return state.train ? state.train.stops.filter((s) => s.latitude != null && s.longitude != null) : [];
}

/* Snap a point onto the route line, segment by segment, in a local flat
 * projection at the visitor's latitude (accurate to a few metres at this scale).
 * Returns the nearest point on the line, how far off the line it is, and which
 * leg of the timetable that point belongs to. */
function projectOnRoute(lat, lon, stops) {
  if (stops.length < 2) return null;
  const ky = 110.574;
  const kx = 111.320 * Math.cos(rad(lat));
  let best = null;
  for (let i = 0; i + 1 < stops.length; i += 1) {
    const a = stops[i];
    const b = stops[i + 1];
    const ax = a.longitude * kx;
    const ay = a.latitude * ky;
    const dx = b.longitude * kx - ax;
    const dy = b.latitude * ky - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((lon * kx - ax) * dx + (lat * ky - ay) * dy) / len2;
    t = Math.min(1, Math.max(0, t));
    const offset = Math.hypot(lon * kx - (ax + t * dx), lat * ky - (ay + t * dy));
    if (!best || offset < best.offsetKm) {
      best = {
        segIndex: i, fraction: t, offsetKm: offset,
        point: { latitude: (ay + t * dy) / ky, longitude: (ax + t * dx) / kx },
      };
    }
  }
  return best;
}

/* The clock the page is showing: the frozen one, or now in IST. */
function pageClockMinutes() {
  if (state.freeze) {
    const [h, m] = ($('clock').value || '00:00').split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  }
  const now = new Date();
  const ist = new Date(now.getTime() + (330 + now.getTimezoneOffset()) * 60000);
  return ist.getHours() * 60 + ist.getMinutes();
}

function clockMinutesOf(hhmm) {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function clockText(minutes) {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function stopView(s) {
  return {
    seq: s.seq, code: s.station_code, name: s.station_name,
    latitude: s.latitude, longitude: s.longitude, distance_km: s.distance_km,
  };
}

/* Decide, from the last fix alone, whether the device can stand in for the train. */
function assessLive() {
  if (!live.on) return { status: live.error || 'off' };
  if (live.error) return { status: live.error };
  if (!state.train) return { status: 'no_train' };
  if (!live.fix) return { status: Date.now() - live.askedAt > LIVE_WAIT_MS ? 'timeout' : 'asking' };
  const age = Date.now() - live.fix.t;
  if (live.fix.accuracy > LIVE_MAX_ACCURACY_M) return { status: 'weak', age };
  if (age > LIVE_STALE_MS) return { status: 'stale', age };
  const stops = placedStops();
  const proj = projectOnRoute(live.fix.lat, live.fix.lon, stops);
  if (!proj) return { status: 'no_route' };
  if (proj.offsetKm > LIVE_NEAR_KM) return { status: 'off_route', proj, age };
  return { status: 'live', proj, age };
}

/* Turn the projection into the same shape the API returns, so the scene, the
 * timeline and the panels keep working on one object. Distance along the route
 * is the timetable's own distance column, interpolated inside the leg, so the
 * kilometres stay comparable with the schedule. */
function livePosition(proj) {
  const stops = placedStops();
  const from = stops[proj.segIndex];
  const to = stops[proj.segIndex + 1];
  const all = state.train.stops;
  const total = all[all.length - 1].distance_km;
  const f = proj.fraction;
  const distance = from.distance_km + f * (to.distance_km - from.distance_km);

  const depMin = from.departure_minute ?? from.arrival_minute;
  const arrMin = to.arrival_minute;
  const schedElapsed = depMin + f * Math.max(0, arrMin - depMin);
  const clock = pageClockMinutes();
  const originDep = clockMinutesOf(all[0].departure || all[0].arrival || '00:00');
  const sinceOrigin = clock - originDep;
  const elapsedNow = sinceOrigin + 1440 * Math.round((schedElapsed - sinceOrigin) / 1440);
  const duration = all[all.length - 1].arrival_minute;
  const scheduledNow = elapsedNow >= 0 && elapsedNow <= duration;
  const implied = scheduledNow ? Math.round(schedElapsed - elapsedNow) : null;

  const absExp = implied == null ? null : originDep + arrMin + implied;

  return {
    live: true,
    status: 'live',
    at: new Date().toISOString(),
    clock: clockText(clock),
    delay_minutes: implied,
    position: proj.point,
    leg: { number: proj.segIndex + 1, from: stopView(from), to: stopView(to), fraction: f },
    distance_from_origin_km: round1(distance),
    remaining_distance_km: round1(total - distance),
    total_distance_km: total,
    next_station: {
      seq: to.seq, code: to.station_code, name: to.station_name, distance_km: to.distance_km,
      scheduled: to.arrival, scheduled_day: to.arrival_day || 1,
      expected: absExp == null ? null : clockText(absExp),
      expected_day: absExp == null ? null : 1 + Math.floor(absExp / 1440),
      eta_minutes: Math.round(arrMin - schedElapsed),
    },
    arrived: false,
    accuracy_m: Math.round(live.fix.accuracy),
    offset_km: round1(proj.offsetKm),
    fix_age_ms: Date.now() - live.fix.t,
  };
}

function ageText(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  return `${m} min ${s % 60 ? `${s % 60} s ` : ''}ago`;
}

function paintLive(a) {
  const [label, cls] = BADGE[a.status] || BADGE.off;
  const badge = $('liveBadge');
  badge.textContent = label;
  badge.className = `livebadge ${cls}`;
  const top = $('topBadge');
  top.textContent = a.status === 'live' ? 'FROM THIS DEVICE' : 'SCHEDULED';
  top.classList.toggle('pill-live', a.status === 'live');
  $('followChip').setAttribute('aria-pressed', live.on ? 'true' : 'false');
  $('followChip').textContent = a.status === 'live' ? 'Following this device' : 'Follow me';

  let note = LIVE_TEXT[a.status] || LIVE_TEXT.off;
  if (a.status === 'off_route' && a.proj) {
    note = `This device is ${round1(a.proj.offsetKm)} km from the ${state.train.number} route, `
         + 'too far to stand in for the train, so its location is not used. The train stays where '
         + 'the timetable puts it.';
  } else if (a.status === 'stale') {
    note = `The last location from this device was ${ageText(a.age)}, too old to place the train. `
         + 'The scheduled position is showing instead.';
  } else if (a.status === 'weak') {
    note = `This device reports its location to within about \u00b1${round1(live.fix.accuracy / 1000)} km, `
         + 'too vague to place a train on a line. The scheduled position is showing instead.';
  }
  if (live.painted !== note) {
    live.painted = note;
    $('liveNote').innerHTML = note;
  }

  // the delay control shifts the schedule, and while the device is the train
  // there is no schedule to shift, so it says so instead of doing nothing
  const isLive = a.status === 'live';
  const delayCtl = $('delayDown').closest('.ctl');
  delayCtl.classList.toggle('is-off', isLive);
  ['delayDown', 'delayUp', 'delayReset'].forEach((id) => { $(id).disabled = isLive; });
  delayCtl.title = isLive ? 'Not used while the position comes from this device' : '';

  const fine = [];
  if (live.fix && (a.status === 'live' || a.status === 'off_route' || a.status === 'stale')) {
    fine.push(`\u00b1${Math.round(live.fix.accuracy)} m`);
    fine.push(ageText(Date.now() - live.fix.t));
  }
  if (a.status === 'live') fine.push(`${round1(a.proj.offsetKm)} km off the line`, 'from this device');
  $('liveFine').textContent = fine.join(' \u00b7 ');
}

function onFix(pos) {
  const c = pos.coords;
  live.fix = { lat: c.latitude, lon: c.longitude, accuracy: c.accuracy ?? Infinity, t: pos.timestamp || Date.now() };
  live.error = '';
  tick();
}

function onFixError(err) {
  // 1 = denied, 2 = unavailable, 3 = timeout. None of them may break the page.
  live.error = err && err.code === 1 ? 'denied'
    : err && err.code === 3 ? 'timeout' : 'unavailable';
  if (live.error === 'denied' && live.watchId != null) {
    navigator.geolocation.clearWatch(live.watchId);
    live.watchId = null;
    live.on = false;
    $('follow').checked = false;
  }
  tick();
}

function startFollow() {
  live.on = true;
  live.askedAt = Date.now();
  live.error = '';
  if (!('geolocation' in navigator) || (window.isSecureContext === false)) {
    live.error = 'unavailable';
    live.on = false;
    $('follow').checked = false;
    tick();
    return;
  }
  if (live.watchId == null) {
    live.watchId = navigator.geolocation.watchPosition(onFix, onFixError, {
      enableHighAccuracy: true, maximumAge: 5000, timeout: 20000,
    });
  }
  tick();
}

function stopFollow() {
  live.on = false;
  live.fix = null;
  live.error = '';
  if (live.watchId != null && 'geolocation' in navigator) {
    navigator.geolocation.clearWatch(live.watchId);
    live.watchId = null;
  }
  tick();
}

/* ------------------------------------------------------------------ api */

async function api(path) {
  const res = await fetch(path);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body?.error?.message || `HTTP ${res.status}`);
    err.body = body;
    err.status = res.status;
    throw err;
  }
  return body;
}

/* ----------------------------------------------------------------- scene
 *
 * A canvas renderer, not a tile map: no keys, no network, no third-party
 * geometry. Station coordinates are real kilometres on a flat projection; the
 * camera orbits the train; buildings are scenery seeded from each station code
 * so the scene is identical on every load. Heights are exaggerated on purpose
 * and the page says so.
 */

const Scene = {
  cv: null, ctx: null, W: 1, H: 1, dpr: 1, focal: 800,
  mode: 'orbit',
  cam: { yaw: Math.PI, pitch: 0.58, dist: 6, fx: 0, fz: 0, fy: 0.5 },
  goal: { yaw: Math.PI, pitch: 0.58, dist: 6, fx: 0, fz: 0, fy: 0.5 },
  zoom: 1,
  pts: [],
  segments: [],
  stations: [],
  buildings: [],
  total: 0,
  train: { x: 0, z: 0, hx: 1, hz: 0, frac: 0, legSec: 0, visible: false, live: false },
  stars: [],
  drag: null,
  last: 0,
  raf: 0,
  userYaw: 0,
  ready: false,
};

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KM_LAT = 110.574;

function sceneInit() {
  const cv = $('sceneCanvas');
  Scene.cv = cv;
  Scene.ctx = cv.getContext('2d');
  const stars = rng(20261228);
  Scene.stars = Array.from({ length: 120 }, () => ({
    x: stars(), y: stars() * 0.55, r: 0.4 + stars() * 1.1, a: 0.15 + stars() * 0.5,
  }));
  const onResize = () => {
    const r = cv.getBoundingClientRect();
    Scene.dpr = Math.min(window.devicePixelRatio || 1, 2);
    Scene.W = Math.max(1, Math.round(r.width));
    Scene.H = Math.max(1, Math.round(r.height));
    cv.width = Math.round(Scene.W * Scene.dpr);
    cv.height = Math.round(Scene.H * Scene.dpr);
    Scene.ctx.setTransform(Scene.dpr, 0, 0, Scene.dpr, 0, 0);
    Scene.focal = (Scene.H / 2) / Math.tan(rad(55) / 2);
    drawScene();
  };
  window.addEventListener('resize', onResize);
  if (window.ResizeObserver) new ResizeObserver(onResize).observe(cv);
  onResize();

  // drag to orbit, wheel to zoom, and nothing that needs a plugin
  let lastX = 0;
  cv.addEventListener('pointerdown', (e) => {
    Scene.drag = { x: e.clientX, y: e.clientY, yaw: Scene.goal.yaw, pitch: Scene.goal.pitch };
    cv.classList.add('dragging');
    cv.setPointerCapture(e.pointerId);
  });
  cv.addEventListener('pointermove', (e) => {
    if (!Scene.drag) return;
    Scene.userYaw = (e.clientX - Scene.drag.x) * 0.006;
    Scene.goal.yaw = Scene.drag.yaw + Scene.userYaw;
    Scene.goal.pitch = Math.min(1.15, Math.max(0.12, Scene.drag.pitch + (e.clientY - Scene.drag.y) * 0.004));
  });
  const end = () => { Scene.drag = null; cv.classList.remove('dragging'); };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    Scene.zoom = Math.min(4, Math.max(0.35, Scene.zoom * (e.deltaY > 0 ? 1.12 : 0.89)));
    updateCamera(true);
  }, { passive: false });

  Scene.raf = requestAnimationFrame(frame);
}

/* Build the flat-km world from the train's own stops. */
function sceneSetRoute(train) {
  const placed = train.stops.filter((s) => s.latitude != null && s.longitude != null);
  Scene.total = train.stops[train.stops.length - 1].distance_km || 0;
  Scene.pts = [];
  Scene.stations = [];
  Scene.segments = [];
  Scene.buildings = [];
  if (!placed.length) { Scene.ready = false; return; }

  let lat0 = 0; let lon0 = 0;
  placed.forEach((s) => { lat0 += s.latitude; lon0 += s.longitude; });
  lat0 /= placed.length; lon0 /= placed.length;
  const kx = 111.320 * Math.cos(rad(lat0));
  Scene.origin = { lat0, lon0, kx };
  const P = (lat, lon) => ({ x: (lon - lon0) * kx, z: (lat - lat0) * KM_LAT });

  Scene.pts = placed.map((s) => ({ ...P(s.latitude, s.longitude), stop: s }));
  for (let i = 0; i + 1 < placed.length; i += 1) {
    const a = Scene.pts[i];
    const b = Scene.pts[i + 1];
    Scene.segments.push({
      a, b, distA: a.stop.distance_km, distB: b.stop.distance_km,
      len: Math.hypot(b.x - a.x, b.z - a.z),
    });
  }
  Scene.stations = Scene.pts.map((p, i) => ({ ...p, idx: i }));

  // Towns around the stations are fixed for the train; the corridor between
  // them is generated per kilometre cell around wherever the camera is, so a
  // long route does not need every building in memory at once.
  Scene.towns = [];
  placed.forEach((st, i) => {
    const r = rng(hashSeed(`town-${st.station_code}-${i}`));
    const base = Scene.pts[i];
    const n = 40 + Math.floor(r() * 20);
    for (let k = 0; k < n; k += 1) {
      const ang = r() * Math.PI * 2;
      const rr = 0.15 + Math.pow(r(), 0.55) * 2.4;
      const tall = r() < 0.2;
      Scene.towns.push({
        x: base.x + Math.cos(ang) * rr, z: base.z + Math.sin(ang) * rr,
        h: tall ? 1.4 + r() * 1.1 : 0.35 + r() * 0.6,
        w: 0.35 + r() * 0.6, seed: r(),
      });
    }
  });
  Scene.cells = new Map();
  Scene.buildings = Scene.towns.slice();
  Scene.sceneryAt = null;
  Scene.ready = true;
  Scene.snapNext = true;
  updateCamera(true);
}

const CELL_KM = 0.9;

/* One deterministic block of buildings per kilometre cell, thinned out the
 * further the cell sits from the line. Cached, so panning back finds the same
 * city it left. */
function cellBuildings(ci, cj) {
  const key = `${ci}:${cj}`;
  const hit = Scene.cells.get(key);
  if (hit) return hit;
  const cx = (ci + 0.5) * CELL_KM;
  const cz = (cj + 0.5) * CELL_KM;
  const near = nearestSegment(cx, cz);
  const d = near ? near.d : 99;
  let out = [];
  if (d < 7) {
    const r = rng(hashSeed(`cell-${ci}-${cj}`));
    const density = d < 1.4 ? 2 : d < 3.2 ? 1 : 0.55;
    const cores = 1 - d / 8;                     // taller the closer to the line
    const count = Math.floor(density) + (r() < density % 1 ? 1 : 0);
    for (let k = 0; k < count; k += 1) {
      if (r() < 0.26) continue;                   // gaps: yards, parks, water
      out.push({
        x: cx + (r() - 0.5) * CELL_KM,
        z: cz + (r() - 0.5) * CELL_KM,
        h: 0.22 + Math.pow(r(), 1.9) * (0.9 + 1.9 * cores),
        w: 0.2 + r() * 0.4,
        seed: r(),
      });
    }
  }
  Scene.cells.set(key, out);
  return out;
}

/* Rebuild the visible set when the camera has moved far enough to matter. */
function rebuildScenery(force) {
  const cx = Scene.cam.fx; const cz = Scene.cam.fz;
  const reach = Scene.cam.dist * 2.6;
  if (!force && Scene.sceneryAt) {
    const moved = Math.hypot(cx - Scene.sceneryAt.x, cz - Scene.sceneryAt.z);
    if (moved < 0.35 && Math.abs(Scene.cam.dist - Scene.sceneryAt.d) < Scene.cam.dist * 0.15) return;
  }
  Scene.sceneryAt = { x: cx, z: cz, d: Scene.cam.dist };
  const out = Scene.towns.filter((b) => Math.hypot(b.x - cx, b.z - cz) < reach);
  const i0 = Math.floor((cx - reach) / CELL_KM);
  const i1 = Math.floor((cx + reach) / CELL_KM);
  const j0 = Math.floor((cz - reach) / CELL_KM);
  const j1 = Math.floor((cz + reach) / CELL_KM);
  for (let i = i0; i <= i1; i += 1) {
    for (let j = j0; j <= j1; j += 1) {
      const list = cellBuildings(i, j);
      for (const b of list) {
        if (Math.hypot(b.x - cx, b.z - cz) < reach) out.push(b);
      }
    }
  }
  if (Scene.cells.size > 9000) Scene.cells.clear();
  Scene.buildings = out;
}

/* World point of the train, from the leg the API put it on. */
function sceneSetTrain(position) {
  if (!position || !position.position || position.position.latitude == null) {
    Scene.train.visible = false;
    return;
  }
  const { lat0, lon0, kx } = Scene.origin;
  const leg = position.leg;
  const px = (position.position.longitude - lon0) * kx;
  const pz = (position.position.latitude - lat0) * KM_LAT;
  let hx = Scene.train.hx; let hz = Scene.train.hz;
  if (leg && leg.from.latitude != null && leg.to.latitude != null) {
    hx = (leg.to.longitude - leg.from.longitude) * kx;
    hz = (leg.to.latitude - leg.from.latitude) * KM_LAT;
    const l = Math.hypot(hx, hz) || 1;
    hx /= l; hz /= l;
    Scene.train.frac = leg.fraction || 0;
    // how long the rest of this leg takes, so the train keeps moving between polls
    const eta = position.next_station ? position.next_station.eta_minutes : 0;
    Scene.train.legSec = Math.max(20, (eta || 30) * 60);
  }
  Scene.train.x = px;
  Scene.train.z = pz;
  Scene.train.hx = hx;
  Scene.train.hz = hz;
  Scene.train.visible = true;
  Scene.train.live = !!position.live;
  updateCamera(!!Scene.snapNext);
  Scene.snapNext = false;
}

function updateCamera(snap) {
  if (!Scene.ready) return;
  const t = Scene.train;
  const fx = t.visible ? t.x : Scene.pts[Math.floor(Scene.pts.length / 2)].x;
  const fz = t.visible ? t.z : Scene.pts[Math.floor(Scene.pts.length / 2)].z;

  // the leg the train is on decides how much of the route is in frame
  let legKm = 40;
  if (t.visible) {
    const near = nearestSegment(t.x, t.z);
    if (near) legKm = Math.max(2, near.len);
  }
  // the frame stays at city scale: the scene reads as a place, not a diagram
  let dist = Math.min(8, Math.max(3.2, legKm * 0.3)) * Scene.zoom;
  let pitch = 0.54;
  const yaw = Math.atan2(t.hz, -t.hx) + Scene.userYaw;
  // look a little ahead of the train, so it sits low in the frame with the
  // route running on into the distance
  let ox = 0; let oz = 0;
  if (t.visible) { ox = t.hx * dist * 0.16; oz = t.hz * dist * 0.16; }

  if (Scene.mode === 'cab') {
    dist = 1.2 * Scene.zoom;
    pitch = 0.14;
    ox = t.hx * dist * 0.9; oz = t.hz * dist * 0.9;
  } else if (Scene.mode === 'night') {
    pitch = 0.42;
  } else if (Scene.mode === 'map') {
    return;
  }
  Scene.goal.fx = fx + ox; Scene.goal.fz = fz + oz;
  Scene.goal.dist = dist; Scene.goal.pitch = pitch; Scene.goal.yaw = yaw;
  Scene.goal.fy = dist * 0.055;
  if (snap) {
    Scene.cam.fx = fx + ox; Scene.cam.fz = fz + oz; Scene.cam.dist = dist;
    Scene.cam.pitch = pitch; Scene.cam.yaw = yaw; Scene.cam.fy = dist * 0.055;
  }
}

function nearestSegment(x, z) {
  let best = null;
  for (const s of Scene.segments) {
    const dx = s.b.x - s.a.x; const dz = s.b.z - s.a.z;
    const len2 = dx * dx + dz * dz;
    let u = len2 === 0 ? 0 : ((x - s.a.x) * dx + (z - s.a.z) * dz) / len2;
    u = Math.min(1, Math.max(0, u));
    const d = Math.hypot(x - (s.a.x + u * dx), z - (s.a.z + u * dz));
    if (!best || d < best.d) best = { d, len: s.len, s };
  }
  return best;
}

/* -------------------------------------------------------------- camera math */

function makeCam() {
  const c = Scene.cam;
  const cp = Math.cos(c.pitch); const sp = Math.sin(c.pitch);
  const cy = Math.cos(c.yaw); const sy = Math.sin(c.yaw);
  const fy0 = c.fy || 0;
  const px = c.fx + c.dist * sy * cp;
  const py = fy0 + c.dist * sp;
  const pz = c.fz + c.dist * cy * cp;
  let fx = c.fx - px; let fy = fy0 - py; let fz = c.fz - pz;
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;
  // right = up x forward
  let rx = fz; let rz = -fx;
  const rl = Math.hypot(rx, rz) || 1;
  rx /= rl; rz /= rl;
  // up' = forward x right
  const ux = fy * rz - fz * 0;
  const uy = fz * rx - fx * rz;
  const uz = fx * 0 - fy * rx;
  return { px, py, pz, fx, fy, fz, rx, rz, ux, uy, uz };
}

function project(cam, x, y, z) {
  const vx = x - cam.px; const vy = y - cam.py; const vz = z - cam.pz;
  const depth = vx * cam.fx + vy * cam.fy + vz * cam.fz;
  if (depth < 0.05) return null;
  const sx = vx * cam.rx + vz * cam.rz;
  const sy = vx * cam.ux + vy * cam.uy + vz * cam.uz;
  const k = Scene.focal / depth;
  return { x: Scene.W / 2 + sx * k, y: Scene.H / 2 - sy * k, k, depth };
}

/* ---------------------------------------------------------------- drawing */

function drawScene() {
  const ctx = Scene.ctx;
  if (!ctx) return;
  const W = Scene.W; const H = Scene.H;
  ctx.clearRect(0, 0, W, H);

  const night = Scene.mode === 'night';
  const sky = ctx.createLinearGradient(0, 0, 0, H);
  if (night) {
    sky.addColorStop(0, '#01030a'); sky.addColorStop(0.55, '#040c1a'); sky.addColorStop(1, '#02060e');
  } else {
    sky.addColorStop(0, '#03070f'); sky.addColorStop(0.42, '#071427');
    sky.addColorStop(0.72, '#0a1e36'); sky.addColorStop(1, '#05101d');
  }
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);

  // stars
  ctx.save();
  for (const s of Scene.stars) {
    ctx.globalAlpha = s.a * (night ? 1 : 0.55);
    ctx.fillStyle = '#dff4ff';
    ctx.beginPath();
    ctx.arc(s.x * W, s.y * H, s.r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  if (!Scene.ready) {
    ctx.fillStyle = 'rgba(150,180,205,.6)';
    ctx.font = '13px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText('Pick a train to draw its route', W / 2, H / 2);
    return;
  }

  const cam = makeCam();
  const horizon = project(cam, Scene.cam.fx + cam.fx * 1e5, 0, Scene.cam.fz + cam.fz * 1e5);
  const hy = horizon ? horizon.y : H * 0.42;

  // ground
  const ground = ctx.createLinearGradient(0, hy, 0, H);
  ground.addColorStop(0, night ? '#04101f' : '#08182b');
  ground.addColorStop(0.35, night ? '#020a15' : '#05101f');
  ground.addColorStop(1, night ? '#01050c' : '#03080f');
  ctx.fillStyle = ground;
  ctx.fillRect(0, Math.max(0, hy), W, H - Math.max(0, hy));

  // horizon haze
  const haze = ctx.createLinearGradient(0, hy - 90, 0, hy + 40);
  haze.addColorStop(0, 'rgba(40,120,190,0)');
  haze.addColorStop(0.72, night ? 'rgba(30,90,150,.20)' : 'rgba(45,130,200,.26)');
  haze.addColorStop(1, 'rgba(20,60,110,0)');
  ctx.fillStyle = haze;
  ctx.fillRect(0, hy - 90, W, 130);

  const unit = Scene.cam.dist * 0.07;   // one height unit, in km
  rebuildScenery(false);
  drawGround(cam, night, hy);
  drawBuildings(cam, unit, night, hy);
  drawRoute(cam, night);
  drawStations(cam, unit, night);
  if (Scene.train.visible) drawTrain(cam, unit, night);
  drawGlow(cam);
}

function drawGlow(cam) {
  const ctx = Scene.ctx;
  const p = Scene.train.visible
    ? project(cam, Scene.train.x, 0, Scene.train.z)
    : project(cam, Scene.cam.fx, 0, Scene.cam.fz);
  if (!p) return;
  const r = Math.min(Scene.W, Scene.H) * 0.55;
  const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
  g.addColorStop(0, 'rgba(50,170,255,.13)');
  g.addColorStop(0.45, 'rgba(40,130,210,.05)');
  g.addColorStop(1, 'rgba(20,80,150,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, Scene.W, Scene.H);
}

/* A faint grid on the ground plane, in the train's own frame: lines along the
 * track and lines across it. It is scenery, not survey data. */
function drawGround(cam, night, hy) {
  const ctx = Scene.ctx;
  const seg = Scene.train.visible ? nearestSegment(Scene.train.x, Scene.train.z) : null;
  const src = seg ? seg.s : Scene.segments[0];
  if (!src) return;
  const dx = src.b.x - src.a.x; const dz = src.b.z - src.a.z;
  const l = Math.hypot(dx, dz) || 1;
  const ux = dx / l; const uz = dz / l;
  const cx = Scene.cam.fx; const cz = Scene.cam.fz;
  const span = Scene.cam.dist * 3.2;
  const step = Scene.cam.dist * 0.22;
  ctx.save();
  ctx.strokeStyle = night ? 'rgba(70,160,235,.1)' : 'rgba(85,175,245,.14)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let o = -span; o <= span; o += step) {
    const p1 = project(cam, cx - ux * span - uz * o, 0, cz - uz * span + ux * o);
    const p2 = project(cam, cx + ux * span - uz * o, 0, cz + uz * span + ux * o);
    if (!p1 || !p2) continue;
    ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y);
  }
  for (let o = -span; o <= span; o += step) {
    const p1 = project(cam, cx + ux * o - uz * span, 0, cz + uz * o + ux * span);
    const p2 = project(cam, cx + ux * o + uz * span, 0, cz + uz * o - ux * span);
    if (!p1 || !p2) continue;
    ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y);
  }
  ctx.stroke();
  ctx.restore();
}

function drawRoute(cam, night) {
  const ctx = Scene.ctx;
  const half = Math.max(0.02, Scene.cam.dist * 0.012);
  const near = Scene.train.visible ? nearestSegment(Scene.train.x, Scene.train.z) : null;
  const activeSeg = near ? near.s : null;

  // the roadbed: one polygon per segment, wide and dark
  for (const s of Scene.segments) {
    const dx = s.b.x - s.a.x; const dz = s.b.z - s.a.z;
    const l = Math.hypot(dx, dz) || 1;
    const nx = (-dz / l) * half; const nz = (dx / l) * half;
    const a1 = project(cam, s.a.x + nx, 0, s.a.z + nz);
    const a2 = project(cam, s.b.x + nx, 0, s.b.z + nz);
    const a3 = project(cam, s.b.x - nx, 0, s.b.z - nz);
    const a4 = project(cam, s.a.x - nx, 0, s.a.z - nz);
    if (!a1 || !a2 || !a3 || !a4) continue;
    ctx.beginPath();
    ctx.moveTo(a1.x, a1.y); ctx.lineTo(a2.x, a2.y); ctx.lineTo(a3.x, a3.y); ctx.lineTo(a4.x, a4.y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(10,26,44,.92)';
    ctx.fill();
  }

  // the line itself, stop to stop, with one glow pass for the whole route
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = night ? 'rgba(80,200,255,.42)' : 'rgba(90,210,255,.55)';
  ctx.lineWidth = 2.2;
  ctx.shadowColor = 'rgba(63,216,255,.85)';
  ctx.shadowBlur = 14;
  ctx.beginPath();
  for (const s of Scene.segments) {
    const a = project(cam, s.a.x, 0, s.a.z);
    const b = project(cam, s.b.x, 0, s.b.z);
    if (!a || !b) continue;
    ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
  }
  ctx.stroke();
  ctx.restore();

  // the leg the train is on, brighter
  if (activeSeg) {
    const a = project(cam, activeSeg.a.x, 0, activeSeg.a.z);
    const b = project(cam, activeSeg.b.x, 0, activeSeg.b.z);
    if (a && b) {
      ctx.save();
      ctx.strokeStyle = '#c9f6ff';
      ctx.lineWidth = 3;
      ctx.shadowColor = '#3fd8ff';
      ctx.shadowBlur = 18;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.restore();
    }
  }
}

function drawStations(cam, unit, night) {
  const ctx = Scene.ctx;
  const beam = Scene.cam.dist * 0.09;
  const far = Scene.cam.dist * 1.6;
  const labels = [];
  for (const st of Scene.stations) {
    const p = project(cam, st.x, 0, st.z);
    if (!p) continue;
    if (p.x < -160 || p.x > Scene.W + 160) continue;
    const d = Math.hypot(st.x - Scene.cam.fx, st.z - Scene.cam.fz);
    if (d > far) continue;
    const top = project(cam, st.x, beam, st.z);
    const fade = Math.max(0.12, 1 - d / far);
    const isNext = state.position && state.position.next_station
      && state.position.next_station.code === st.stop.station_code;

    ctx.save();
    const grad = ctx.createLinearGradient(p.x, p.y, top ? top.x : p.x, top ? top.y : p.y);
    grad.addColorStop(0, `rgba(63,216,255,${0.55 * fade})`);
    grad.addColorStop(1, 'rgba(63,216,255,0)');
    ctx.strokeStyle = grad;
    ctx.lineWidth = isNext ? 2.4 : 1.6;
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(top ? top.x : p.x, top ? top.y : p.y - beam * 20);
    ctx.stroke();

    ctx.shadowColor = 'rgba(63,216,255,.9)';
    ctx.shadowBlur = 14;
    ctx.fillStyle = isNext ? '#bff4ff' : '#5fe0ff';
    ctx.beginPath();
    ctx.arc(p.x, p.y, isNext ? 5.5 : 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    if (d < far * 0.72) labels.push({ st, p, top, fade, isNext });
  }
  // nearest labels last so they sit on top, capped so the scene stays readable
  labels.sort((a, b) => b.p.y - a.p.y);
  const shown = labels.slice(0, 9);
  ctx.save();
  ctx.textAlign = 'center';
  for (const L of shown) {
    const y = L.top ? L.top.y - 6 : L.p.y - 26;
    ctx.globalAlpha = Math.min(1, L.fade * 1.5);
    ctx.fillStyle = L.isNext ? '#eafaff' : 'rgba(206,232,250,.92)';
    ctx.font = `${L.isNext ? '600 ' : ''}11px -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.fillText(L.st.stop.station_name.trim(), L.p.x, y);
    ctx.fillStyle = L.isNext ? '#5fe0ff' : 'rgba(120,175,215,.75)';
    ctx.font = '9px ui-monospace, monospace';
    ctx.fillText(L.st.stop.station_code, L.p.x, y + 11);
  }
  ctx.restore();
}

function drawBuildings(cam, unit, night, hy) {
  const ctx = Scene.ctx;
  const D = Scene.cam.dist;
  const reach = D * 2.4;
  const list = [];
  for (const b of Scene.buildings) {
    const d = Math.hypot(b.x - Scene.cam.fx, b.z - Scene.cam.fz);
    if (d > reach) continue;
    list.push({ b, d });
  }
  // keep the nearest blocks, then paint them far to near
  list.sort((p, q) => p.d - q.d);
  if (list.length > 460) list.length = 460;
  list.reverse();

  const n = list.length;
  for (let i = 0; i < n; i += 1) {
    const b = list[i].b;
    const h = b.h * D * 0.12;
    const hw = b.w * D * 0.03;
    const base = [
      project(cam, b.x - hw, 0, b.z - hw), project(cam, b.x + hw, 0, b.z - hw),
      project(cam, b.x + hw, 0, b.z + hw), project(cam, b.x - hw, 0, b.z + hw),
    ];
    const top = [
      project(cam, b.x - hw, h, b.z - hw), project(cam, b.x + hw, h, b.z - hw),
      project(cam, b.x + hw, h, b.z + hw), project(cam, b.x - hw, h, b.z + hw),
    ];
    if (base.some((p) => !p) || top.some((p) => !p)) continue;

    const shade = 0.4 + b.seed * 0.6;

    // contact shadow, so the block sits on the ground instead of floating
    ctx.beginPath();
    ctx.moveTo(base[0].x, base[0].y); ctx.lineTo(base[1].x, base[1].y);
    ctx.lineTo(base[2].x, base[2].y); ctx.lineTo(base[3].x, base[3].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(1,4,9,.55)';
    ctx.fill();

    const body = night
      ? `rgb(${Math.round(6 + 6 * shade)},${Math.round(14 + 12 * shade)},${Math.round(26 + 22 * shade)})`
      : `rgb(${Math.round(9 + 10 * shade)},${Math.round(20 + 17 * shade)},${Math.round(36 + 30 * shade)})`;

    for (let e = 0; e < 4; e += 1) {
      const j = (e + 1) % 4;
      const nrmX = (e === 0 || e === 3) ? -1 : 1;
      const nrmZ = (e < 2) ? -1 : 1;
      const fx2 = b.x + nrmX * hw;
      const fz2 = b.z + nrmZ * hw;
      if (nrmX * (cam.px - fx2) + nrmZ * (cam.pz - fz2) <= 0) continue;
      ctx.beginPath();
      ctx.moveTo(base[e].x, base[e].y);
      ctx.lineTo(base[j].x, base[j].y);
      ctx.lineTo(top[j].x, top[j].y);
      ctx.lineTo(top[e].x, top[e].y);
      ctx.closePath();
      ctx.fillStyle = body;
      ctx.fill();
      ctx.strokeStyle = `rgba(96,190,255,${0.1 + b.seed * 0.16})`;
      ctx.lineWidth = 0.7;
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.moveTo(top[0].x, top[0].y); ctx.lineTo(top[1].x, top[1].y);
    ctx.lineTo(top[2].x, top[2].y); ctx.lineTo(top[3].x, top[3].y);
    ctx.closePath();
    ctx.fillStyle = night ? 'rgba(18,40,66,1)' : 'rgba(24,52,84,1)';
    ctx.fill();
    ctx.strokeStyle = `rgba(120,215,255,${0.28 + b.seed * 0.3})`;
    ctx.lineWidth = 1;
    ctx.stroke();

    const wpx = Math.abs(top[1].x - top[0].x);
    const hpx = Math.abs(base[0].y - top[0].y);
    if (wpx > 6 && hpx > 8 && i < 150) {
      ctx.save();
      ctx.globalAlpha = 0.6;
      ctx.fillStyle = b.seed > 0.62 ? 'rgba(150,235,255,.85)' : 'rgba(255,200,130,.7)';
      const rows = Math.min(9, Math.max(2, Math.round(hpx / 9)));
      const x0 = Math.min(top[0].x, top[1].x) + wpx * 0.2;
      const bw = Math.max(1, wpx * 0.6);
      for (let r0 = 1; r0 <= rows; r0 += 1) {
        const y = base[0].y - (hpx * r0) / (rows + 1);
        ctx.fillRect(x0, y, bw, Math.max(1, hpx / (rows * 6)));
      }
      ctx.restore();
    }
  }
}

function drawTrain(cam, unit, night) {
  const ctx = Scene.ctx;
  const t = Scene.train;
  const len = Scene.cam.dist * 0.072;
  const wid = len * 0.34;
  const hei = wid * 1.35;
  const hx = t.hx; const hz = t.hz;
  const nx = -hz; const nz = hx;

  ctx.save();
  // the wake: the leg already run, fading out behind the train
  ctx.strokeStyle = t.live ? 'rgba(53,224,161,.55)' : 'rgba(190,245,255,.6)';
  ctx.lineWidth = 3;
  ctx.shadowColor = t.live ? '#35e0a1' : '#3fd8ff';
  ctx.shadowBlur = 16;
  ctx.beginPath();
  let started = false;
  for (let k = 3.4; k >= 0; k -= 0.2) {
    const d = k * len;
    const p = project(cam, t.x - hx * d, hei * 0.35, t.z - hz * d);
    if (!p) continue;
    if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y);
  }
  if (started) ctx.stroke();
  ctx.restore();

  // five coaches
  for (let i = 4; i >= 0; i -= 1) {
    const off = (i + 0.35) * len * 1.06;
    const cx = t.x - hx * off;
    const cz = t.z - hz * off;
    const quad = [
      [cx - hx * len / 2 - nx * wid / 2, cz - hz * len / 2 - nz * wid / 2],
      [cx + hx * len / 2 - nx * wid / 2, cz + hz * len / 2 - nz * wid / 2],
      [cx + hx * len / 2 + nx * wid / 2, cz + hz * len / 2 + nz * wid / 2],
      [cx - hx * len / 2 + nx * wid / 2, cz - hz * len / 2 + nz * wid / 2],
    ];
    const base = quad.map(([x, z]) => project(cam, x, 0, z));
    const top = quad.map(([x, z]) => project(cam, x, hei, z));
    if (base.some((p) => !p) || top.some((p) => !p)) continue;

    // sides
    for (let e = 0; e < 4; e += 1) {
      const j = (e + 1) % 4;
      const mx = (quad[e][0] + quad[j][0]) / 2;
      const mz = (quad[e][1] + quad[j][1]) / 2;
      if ((cam.px - mx) * ((quad[e][0] + quad[j][0]) / 2 - cx)
        + (cam.pz - mz) * ((quad[e][1] + quad[j][1]) / 2 - cz) <= 0) continue;
      ctx.beginPath();
      ctx.moveTo(base[e].x, base[e].y); ctx.lineTo(base[j].x, base[j].y);
      ctx.lineTo(top[j].x, top[j].y); ctx.lineTo(top[e].x, top[e].y);
      ctx.closePath();
      const g2 = ctx.createLinearGradient(0, top[e].y, 0, base[e].y);
      g2.addColorStop(0, i === 0 ? '#ffffff' : '#f2fbff');
      g2.addColorStop(0.62, i === 0 ? '#e6f6ff' : '#dceffb');
      g2.addColorStop(1, '#9dc3d8');
      ctx.fillStyle = g2;
      ctx.fill();
      ctx.strokeStyle = 'rgba(150,220,255,.75)';
      ctx.lineWidth = 0.8;
      ctx.stroke();
      const wTop = 0.42; const wBot = 0.74;
      ctx.beginPath();
      ctx.moveTo(base[e].x + (top[e].x - base[e].x) * wTop, base[e].y + (top[e].y - base[e].y) * wTop);
      ctx.lineTo(base[j].x + (top[j].x - base[j].x) * wTop, base[j].y + (top[j].y - base[j].y) * wTop);
      ctx.lineTo(base[j].x + (top[j].x - base[j].x) * wBot, base[j].y + (top[j].y - base[j].y) * wBot);
      ctx.lineTo(base[e].x + (top[e].x - base[e].x) * wBot, base[e].y + (top[e].y - base[e].y) * wBot);
      ctx.closePath();
      ctx.fillStyle = 'rgba(18,58,88,.92)';
      ctx.fill();
    }
    // roof
    ctx.beginPath();
    ctx.moveTo(top[0].x, top[0].y); ctx.lineTo(top[1].x, top[1].y);
    ctx.lineTo(top[2].x, top[2].y); ctx.lineTo(top[3].x, top[3].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(248,253,255,.99)';
    ctx.fill();

  }

  // headlight
  const nose = project(cam, t.x + hx * len * 0.9, hei * 0.4, t.z + hz * len * 0.9);
  if (nose) {
    const r = Math.max(14, Math.min(70, 90 * (nose.k / Scene.focal) * 3));
    const g = ctx.createRadialGradient(nose.x, nose.y, 0, nose.x, nose.y, r);
    g.addColorStop(0, t.live ? 'rgba(53,224,161,.85)' : 'rgba(210,248,255,.9)');
    g.addColorStop(0.35, t.live ? 'rgba(53,224,161,.25)' : 'rgba(120,225,255,.28)');
    g.addColorStop(1, 'rgba(63,216,255,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(nose.x, nose.y, r, 0, Math.PI * 2);
    ctx.fill();
  }
}

/* ------------------------------------------------------------------ loop */

function frame(ts) {
  Scene.raf = requestAnimationFrame(frame);
  const now = ts || 0;
  const dt = Math.min(0.1, (now - (Scene.last || now)) / 1000);
  Scene.last = now;
  if (!Scene.cv || Scene.mode === 'map') return;
  if (document.hidden) return;

  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ease the camera
  const k = 1 - Math.exp(-dt * 3.2);
  Scene.cam.fx += (Scene.goal.fx - Scene.cam.fx) * k;
  Scene.cam.fz += (Scene.goal.fz - Scene.cam.fz) * k;
  Scene.cam.dist += (Scene.goal.dist - Scene.cam.dist) * k;
  Scene.cam.pitch += (Scene.goal.pitch - Scene.cam.pitch) * k;
  Scene.cam.yaw += (Scene.goal.yaw - Scene.cam.yaw) * k;
  Scene.cam.fy += ((Scene.goal.fy || 0) - (Scene.cam.fy || 0)) * k;

  // advance the train along its leg at the timetable's own pace, so it keeps
  // moving between polls without inventing anything: the leg's remaining time
  // is what the API returned
  if (Scene.train.visible && !reduce && Scene.train.legSec > 0) {
    const step = dt / Scene.train.legSec;
    const f = Math.min(1, Scene.train.frac + step);
    Scene.train.frac = f;
  }
  if (Scene.train.visible) {
    const seg = currentSegment();
    if (seg) {
      Scene.train.x = seg.a.x + (seg.b.x - seg.a.x) * Scene.train.frac;
      Scene.train.z = seg.a.z + (seg.b.z - seg.a.z) * Scene.train.frac;
    }
  }

  drawScene();
  placeTrainCard();
}

function currentSegment() {
  if (!Scene.segments.length || !state.position || !state.position.leg) return null;
  const legNo = state.position.leg.number;
  const from = state.position.leg.from;
  const to = state.position.leg.to;
  let found = null;
  for (const s of Scene.segments) {
    if (s.a.stop.station_code === from.code && s.b.stop.station_code === to.code) { found = s; break; }
  }
  if (!found && legNo) found = Scene.segments[Math.min(Scene.segments.length - 1, legNo - 1)] || null;
  return found;
}

function placeTrainCard() {
  const card = $('trainCard');
  if (!card || !Scene.ready || !Scene.train.visible || Scene.mode === 'map') {
    if (card) card.hidden = true;
    return;
  }
  const p = project(makeCam(), Scene.train.x, Scene.cam.dist * 0.02, Scene.train.z);
  if (!p || p.x < 70 || p.x > Scene.W - 70 || p.y < 150 || p.y > Scene.H - 20) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  card.style.left = `${p.x}px`;
  card.style.top = `${p.y}px`;
}

/* ------------------------------------------------------------------ data */

const DEFAULT_TRAINS = ['12137', '12951', '12621', '12301', '12615', '12002', '12841', '12925'];

async function loadTrain(number, opts = {}) {
  const num = String(number).trim().toUpperCase();
  if (!num) return;
  try {
    const train = await api(`/trains/${num}`);
    state.train = train;
    $('results').hidden = true;
    $('q').value = '';
    Scene.zoom = 1;
    Scene.userYaw = 0;
    sceneSetRoute(train);
    const legIdx = 0;
    renderBoardFor({ code: train.origin.code, name: train.origin.name });
    await refreshPosition();
    if (!opts.silent) $('q').blur();
  } catch (err) {
    showSearchMessage(err.message || 'That train is not in the timetable.');
  }
}

async function refreshPosition() {
  if (!state.train) return;
  const q = new URLSearchParams();
  if (state.freeze) q.set('at', $('clock').value || '12:00');
  if (state.delay) q.set('delay_minutes', String(state.delay));
  try {
    const p = await api(`/trains/${state.train.number}/position?${q.toString()}`);
    state.position = p;
    state.lastFetch = Date.now();
    renderAll();
  } catch (err) {
    $('dockNote').textContent = err.message || 'The position could not be read.';
  }
}

async function renderBoardFor(station) {
  const code = (station && station.code) || (state.train && state.train.origin.code);
  if (!code) return;
  state.board.code = code;
  state.board.name = (station && station.name) || code;
  $('boardStation').textContent = `${state.board.name} · ${code}`;
  try {
    const data = await api(`/stations/${encodeURIComponent(code)}?limit=400`);
    state.board.trains = data.trains || [];
    state.board.name = data.name || state.board.name;
    $('boardStation').textContent = `${state.board.name} · ${code}`;
  } catch (err) {
    state.board.trains = [];
  }
  renderBoard();
}

/* ---------------------------------------------------------------- render */

function renderAll() {
  if (state.position) sceneSetTrain(state.position);
  renderHeader();
  renderTrainCard();
  renderTelemetry();
  renderTimeline();
  renderBoard();
  renderMap();
}

function renderHeader() {
  const p = state.position;
  const t = state.train;
  $('clockChip').textContent = p && p.clock ? p.clock : clockText(pageClockMinutes());
  if (!t) return;
  $('teleNum').textContent = `#${t.number}`;
  if (p && p.leg) {
    $('tcNum').textContent = `TRAIN #${t.number} · ${p.leg.number ? `LEG ${p.leg.number}` : 'AT STATION'}`;
  }
  if (p && p.status === 'running') {
    const speed = legSpeed(t.stops, legIndex(t.stops, p.leg));
    $('tcLine').textContent = speed
      ? `${p.leg.from.name.trim()} → ${p.leg.to.name.trim()} · ${Math.round(speed)} km/h scheduled`
      : `${p.leg.from.name.trim()} → ${p.leg.to.name.trim()}`;
  } else if (p) {
    $('tcLine').textContent = p.status === 'does_not_run_today' ? 'does not run today' : 'not running at this hour';
  }
}

function renderTrainCard() {
  const t = state.train;
  const card = $('trainCard');
  if (!t) { card.hidden = true; return; }
  $('tcNum').textContent = `TRAIN #${t.number}`;
  $('tcName').textContent = `${t.name.trim()}`;
  if (!state.position || !state.position.leg) {
    $('tcLine').textContent = `${t.origin.name.trim()} → ${t.destination.name.trim()}`;
  }
}

/* ---- scheduled speed: the timetable's distance over the timetable's time */

function legSpeeds(stops) {
  const out = [];
  for (let i = 0; i + 1 < stops.length; i += 1) {
    const a = stops[i]; const b = stops[i + 1];
    const dep = a.departure_minute ?? a.arrival_minute;
    const arr = b.arrival_minute;
    const km = (b.distance_km || 0) - (a.distance_km || 0);
    const mins = arr - dep;
    out.push({
      i, km, mins,
      speed: mins > 0 && km > 0 ? km / (mins / 60) : null,
      from: a, to: b,
    });
  }
  return out;
}

function legIndex(stops, leg) {
  if (!leg) return -1;
  for (let i = 0; i + 1 < stops.length; i += 1) {
    if (stops[i].station_code === leg.from.code && stops[i + 1].station_code === leg.to.code) return i;
  }
  return leg.number ? Math.min(stops.length - 2, leg.number - 1) : -1;
}

function legSpeed(stops, i) {
  if (i < 0) return null;
  const s = legSpeeds(stops)[i];
  return s ? s.speed : null;
}

function renderTelemetry() {
  const t = state.train;
  const p = state.position;
  if (!t) return;
  const speeds = legSpeeds(t.stops);
  const li = p ? legIndex(t.stops, p.leg) : -1;
  const nowSpeed = li >= 0 && speeds[li] ? speeds[li].speed : null;

  // gauge
  const peak = Math.max(60, ...speeds.map((s) => s.speed || 0));
  const gmax = Math.ceil(peak / 20) * 20;
  const frac = nowSpeed ? Math.min(1, nowSpeed / gmax) : 0;
  const R = 80; const CX = 100; const CY = 104;
  const A0 = Math.PI; const A1 = 2 * Math.PI;
  const angle = A0 + (A1 - A0) * frac;
  const arc = `M ${CX + R * Math.cos(A0)} ${CY + R * Math.sin(A0)} A ${R} ${R} 0 0 1 ${CX + R * Math.cos(angle)} ${CY + R * Math.sin(angle)}`;
  $('gaugeFill').setAttribute('d', frac > 0.001 ? arc : 'M 0 0');
  const nx = CX + R * 0.92 * Math.cos(angle);
  const ny = CY + R * 0.92 * Math.sin(angle);
  const needle = $('gaugeNeedle');
  needle.setAttribute('x1', CX); needle.setAttribute('y1', CY);
  needle.setAttribute('x2', nx.toFixed(1)); needle.setAttribute('y2', ny.toFixed(1));
  $('gaugeVal').textContent = nowSpeed ? String(Math.round(nowSpeed)) : '--';

  // ticks
  const ticks = $('gaugeTicks');
  ticks.innerHTML = '';
  for (let i = 0; i <= 4; i += 1) {
    const a = A0 + (A1 - A0) * (i / 4);
    const x1 = CX + (R - 12) * Math.cos(a); const y1 = CY + (R - 12) * Math.sin(a);
    const x2 = CX + (R - 4) * Math.cos(a); const y2 = CY + (R - 4) * Math.sin(a);
    const lx = CX + (R - 22) * Math.cos(a); const ly = CY + (R - 22) * Math.sin(a) + 3;
    ticks.insertAdjacentHTML('beforeend',
      `<line class="g-tick" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"/>`
      + `<text class="g-tick-label" x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle">${Math.round(gmax * i / 4)}</text>`);
  }
  $('gaugeCap').textContent = li >= 0
    ? `scheduled average · leg ${li + 1}`
    : 'scheduled average, this leg';
  $('gaugeCap').title = li >= 0 ? `${p.leg.from.name.trim()} to ${p.leg.to.name.trim()}` : '';

  // sparkline of the whole run
  const total = t.stops[t.stops.length - 1].distance_km || 1;
  const pts = speeds.map((s) => {
    const x = 4 + ((s.from.distance_km || 0) / total) * 272;
    const y = 54 - Math.min(1, (s.speed || 0) / gmax) * 46;
    return [x, y];
  });
  if (pts.length) {
    const line = pts.map((q, i) => `${i ? 'L' : 'M'}${q[0].toFixed(1)} ${q[1].toFixed(1)}`).join(' ');
    $('sparkLine').setAttribute('d', line);
    $('sparkArea').setAttribute('d', `${line} L${pts[pts.length - 1][0].toFixed(1)} 58 L${pts[0][0].toFixed(1)} 58 Z`);
    const now = li >= 0 && pts[li] ? pts[li] : null;
    const dot = $('sparkNow');
    dot.setAttribute('cx', now ? now[0].toFixed(1) : -10);
    dot.setAttribute('cy', now ? now[1].toFixed(1) : -10);
  }
  $('sparkFrom').textContent = `${t.origin.code} 0 km`;
  $('sparkTo').textContent = `${t.destination.code} ${Math.round(total)} km`;
  $('sparkCap').textContent = li >= 0 ? `leg ${li + 1} of ${speeds.length}` : `${speeds.length} legs`;

  // stats
  const ns = p && p.next_station;
  const stats = [
    ['Next stop', ns ? ns.name.trim() : (p && p.arrived ? 'terminus' : '-'), ns ? ns.code : ''],
    ['Scheduled arr.', ns ? ns.scheduled : '-', ns ? `day ${ns.scheduled_day}` : ''],
    ['Expected arr.', ns && ns.expected ? ns.expected : '-', state.delay ? `${state.delay > 0 ? '+' : ''}${state.delay} min` : 'on the timetable'],
    ['To next stop', ns ? `${Math.round((ns.distance_km || 0) - (p.distance_from_origin_km || 0))} km` : '-', ns ? `~${Math.round(ns.eta_minutes)} min` : ''],
    ['Run so far', p && p.distance_from_origin_km != null ? `${Math.round(p.distance_from_origin_km)} km` : '-', `of ${Math.round(p ? p.total_distance_km : total)} km`],
    ['Remaining', p && p.remaining_distance_km != null ? `${Math.round(p.remaining_distance_km)} km` : '-', `${t.duration || ''}`],
  ];
  $('stats').innerHTML = stats.map(([k, v, s]) => `
    <div class="stat">
      <div class="k">${esc(k)}</div>
      <div class="v">${esc(String(v))}</div>
      ${s ? `<div class="s">${esc(String(s))}</div>` : ''}
    </div>`).join('');
  $('stats').insertAdjacentHTML('beforeend',
    `<p class="statline">${esc(`${t.duration || '-'} end to end · ${t.stop_count} stops · ${t.day_count} day(s) · runs ${t.runs_on || 'as published'}`)}</p>`);
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderTimeline() {
  const t = state.train;
  const p = state.position;
  if (!t) return;
  const total = t.stops[t.stops.length - 1].distance_km || 1;
  const dots = $('tlDots');
  const labels = $('tlLabels');
  const frac = p && p.distance_from_origin_km != null ? Math.min(1, Math.max(0, p.distance_from_origin_km / total)) : 0;

  const stops = t.stops;
  const step = Math.max(1, Math.ceil(stops.length / 34));
  let html = '';
  stops.forEach((s, i) => {
    const f = (s.distance_km || 0) / total;
    const big = i === 0 || i === stops.length - 1 || f <= frac + 0.0001;
    if (i % step !== 0 && !big) return;
    html += `<span class="tl-dot${big ? ' big' : ''}${f <= frac ? ' passed' : ''}" style="left:${(f * 100).toFixed(2)}%"></span>`;
  });
  dots.innerHTML = html;
  $('tlDone').style.width = `${(frac * 100).toFixed(2)}%`;
  $('tlTrain').style.left = `${(frac * 100).toFixed(2)}%`;

  // labels: the ends, plus a window around the train
  const li = p ? legIndex(stops, p.leg) : 0;
  const idx = new Set([0, stops.length - 1]);
  for (let k = -2; k <= 3; k += 1) {
    const j = (li >= 0 ? li : 0) + k;
    if (j >= 0 && j < stops.length) idx.add(j);
  }
  const chosen = [...idx].sort((a, b) => a - b);
  let lh = '';
  let lastPct = -99;
  const seen = new Set();
  chosen.forEach((i) => {
    const s = stops[i];
    if (seen.has(s.station_code)) return;
    const pct = Math.min(97, Math.max(3, ((s.distance_km || 0) / total) * 100));
    if (pct - lastPct < 11) return;
    seen.add(s.station_code);
    lastPct = pct;
    const isNow = i === li + 1 || (i === li);
    const cls = i === 0 || i === stops.length - 1 ? 'end' : (isNow ? 'now' : '');
    lh += `<span class="tl-label ${cls}" style="left:${pct.toFixed(2)}%">${esc(s.station_name.trim())}<span class="code">${esc(s.station_code)}${s.departure ? ` · ${s.departure}` : ''}</span></span>`;
  });
  labels.innerHTML = lh;

  const note = [];
  if (p && p.status === 'running') {
    note.push(`Scheduled position at ${p.clock || clockText(pageClockMinutes())} IST`);
    if (p.next_station) note.push(`next stop ${p.next_station.name.trim()} (${p.next_station.code}) at ${p.next_station.expected || p.next_station.scheduled}`);
    note.push(state.delay ? `${state.delay > 0 ? '+' : ''}${state.delay} min dialled in` : 'no delay dialled in');
  } else if (p && p.message) {
    note.push(p.message);
  } else {
    note.push('Waiting for the position.');
  }
  $('dockNote').textContent = note.join(' · ');
}

function renderBoard() {
  const body = $('boardBody');
  const t = state.train;
  const tab = state.board.tab;

  if (tab === 'route') {
    if (!t) { body.innerHTML = '<div class="board-empty">Pick a train.</div>'; return; }
    const li = state.position ? legIndex(t.stops, state.position.leg) : -1;
    body.innerHTML = t.stops.map((s, i) => {
      const time = s.departure || s.arrival || '-';
      const isNow = i === li || i === li + 1;
      const sub = `${s.arrival ? `arr ${s.arrival}` : 'origin'} · ${s.departure ? `dep ${s.departure}` : 'terminus'}${s.halt_minutes ? ` · ${s.halt_minutes} min halt` : ''}`;
      return `<div class="row${isNow ? ' is-on' : ''}">
        <span class="t">${esc(time)}</span>
        <span><span class="n"><b>${esc(s.station_code)}</b> ${esc(s.station_name.trim())}</span>
        <span class="d">${esc(sub)} · ${Math.round(s.distance_km || 0)} km</span></span>
        <span class="st"><span class="tagpill ${isNow ? 'sel' : 'past'}">${isNow ? 'HERE' : `D${s.departure_day || 1}`}</span></span>
      </div>`;
    }).join('');
    return;
  }

  const rows = state.board.trains
    .map((r) => ({
      ...r,
      mins: clockMinutesOf(tab === 'dep' ? r.departure : r.arrival),
    }))
    .filter((r) => (tab === 'dep' ? r.departure : r.arrival))
    .sort((a, b) => a.mins - b.mins);

  if (!rows.length) {
    body.innerHTML = `<div class="board-empty">No ${tab === 'dep' ? 'departures' : 'arrivals'} listed at this station.</div>`;
    return;
  }
  const nowMin = pageClockMinutes();
  body.innerHTML = rows.map((r) => {
    const sel = t && r.number === t.number;
    const late = sel && state.delay;
    const past = r.mins < nowMin - 5;
    const where = tab === 'dep' ? r.destination : r.origin;
    const pill = late ? `<span class="tagpill late">${state.delay > 0 ? '+' : ''}${state.delay} MIN</span>`
      : sel ? '<span class="tagpill sel">SHOWING</span>'
        : past ? '<span class="tagpill past">EARLIER</span>'
          : '<span class="tagpill">SCHEDULED</span>';
    return `<button class="row${sel ? ' is-on' : ''}" data-train="${esc(r.number)}">
      <span class="t">${esc(tab === 'dep' ? r.departure : r.arrival)}</span>
      <span><span class="n"><b>${esc(r.number)}</b> ${esc(r.name.trim())}</span>
      <span class="d">${tab === 'dep' ? 'to' : 'from'} ${esc(where.name.trim())} (${esc(where.code)})${r.day && r.day > 1 ? ` · day ${r.day}` : ''}</span></span>
      <span class="st">${pill}</span>
    </button>`;
  }).join('');

  // open the list at the next thing to happen, not at 00:03
  const idx = rows.findIndex((r) => r.mins >= nowMin - 2);
  if (idx > 0) {
    const target = body.children[idx];
    if (target) body.scrollTop = Math.max(0, target.offsetTop - body.offsetTop - 6);
  }
}

/* -------------------------------------------------------------- 2D map */

function initMap() {
  if (state.map) return;
  state.map = L.map('map', { zoomControl: true, attributionControl: true });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(state.map);
  state.layers.route = L.polyline([], { color: '#5fe0ff', weight: 3, opacity: 0.75 }).addTo(state.map);
  state.layers.done = L.polyline([], { color: '#bff4ff', weight: 4, opacity: 0.95 }).addTo(state.map);
  state.layers.stops = L.layerGroup().addTo(state.map);
  state.layers.train = L.marker([0, 0], { opacity: 0 }).addTo(state.map);
  setTimeout(() => state.map.invalidateSize(), 60);
}

function renderMap() {
  if (Scene.mode !== 'map' || !state.map || !state.train) return;
  const placed = placedStops();
  const coords = placed.map((s) => [s.latitude, s.longitude]);
  state.layers.route.setLatLngs(coords);
  state.layers.stops.clearLayers();
  placed.forEach((s) => {
    L.circleMarker([s.latitude, s.longitude], {
      radius: 3.2, color: '#5fe0ff', weight: 1, fillColor: '#0a1a2c', fillOpacity: 1,
    }).bindTooltip(`${s.station_code} ${s.station_name.trim()}`, { direction: 'top' })
      .addTo(state.layers.stops);
  });
  const p = state.position;
  if (p && p.position && p.position.latitude != null) {
    const at = [p.position.latitude, p.position.longitude];
    state.layers.train.setLatLng(at).setOpacity(1);
    const done = placed.filter((s) => s.distance_km <= (p.distance_from_origin_km || 0));
    state.layers.done.setLatLngs([...done.map((s) => [s.latitude, s.longitude]), at]);
    if (!state.mapFitted) {
      state.map.fitBounds(coords, { padding: [30, 30] });
      state.mapFitted = true;
    }
  } else {
    state.layers.train.setOpacity(0);
  }
}

/* ---------------------------------------------------------------- search */

function showSearchMessage(msg) {
  const box = $('results');
  box.hidden = false;
  box.innerHTML = `<div class="board-empty">${esc(msg)}</div>`;
}

let searchTimer = null;

async function doSearch(q) {
  const term = (q || '').trim();
  if (term.length < 1) { $('results').hidden = true; return; }
  const seq = ++state.searchSeq;
  try {
    const [trains, stations] = await Promise.all([
      api(`/search?q=${encodeURIComponent(term)}`).catch(() => ({ results: [] })),
      api(`/stations?q=${encodeURIComponent(term)}`).catch(() => ({ stations: [] })),
    ]);
    if (seq !== state.searchSeq) return;
    const hits = [];
    (stations.stations || []).slice(0, 3).forEach((s) => hits.push({
      kind: 'station', code: s.code, name: s.name, sub: 'station · set the board here',
    }));
    (trains.results || []).slice(0, 8).forEach((r) => hits.push({
      kind: 'train', number: r.number, name: r.name,
      sub: `${r.origin.name.trim()} → ${r.destination.name.trim()}`,
    }));
    if (!hits.length) { showSearchMessage(`Nothing in the timetable matches "${term}".`); return; }
    const box = $('results');
    box.hidden = false;
    box.innerHTML = hits.map((h) => (h.kind === 'train'
      ? `<button class="row" data-train="${esc(h.number)}">
           <span class="t">${esc(h.number)}</span>
           <span><span class="n">${esc(h.name.trim())}</span><span class="d">${esc(h.sub)}</span></span>
           <span class="st"><span class="tagpill">TRAIN</span></span></button>`
      : `<button class="row" data-station="${esc(h.code)}" data-station-name="${esc(h.name)}">
           <span class="t">${esc(h.code)}</span>
           <span><span class="n">${esc(h.name.trim())}</span><span class="d">${esc(h.sub)}</span></span>
           <span class="st"><span class="tagpill sel">STATION</span></span></button>`)).join('');
  } catch (err) {
    showSearchMessage('The search failed. Is the API running?');
  }
}

/* ---------------------------------------------------------------- views */

function setView(mode) {
  Scene.mode = mode;
  document.querySelectorAll('.vpill').forEach((b) => {
    b.classList.toggle('is-on', b.dataset.view === mode);
  });
  const isMap = mode === 'map';
  $('map').hidden = !isMap;
  $('sceneCanvas').style.display = isMap ? 'none' : 'block';
  $('trainCard').hidden = isMap;
  if (isMap) {
    initMap();
    renderMap();
  } else {
    Scene.userYaw = 0;
    updateCamera(true);
  }
}

/* ----------------------------------------------------------------- wire */

function tick() {
  const a = assessLive();
  paintLive(a);
  if (a.status === 'live') {
    state.position = livePosition(a.proj);
    renderAll();
    return;
  }
  refreshPosition();
}

function setDelay(next) {
  state.delay = Math.max(-120, Math.min(240, next));
  $('delayOut').textContent = `${state.delay > 0 ? '+' : ''}${state.delay} min`;
  tick();
}

function wire() {
  $('heroForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('q').value.trim();
    if (!v) return;
    const asTrain = /^\d{4,5}[A-Z]?$/i.test(v);
    if (asTrain) loadTrain(v);
    else doSearch(v);
  });

  $('q').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const v = e.target.value;
    searchTimer = setTimeout(() => doSearch(v), 180);
  });

  $('q').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('results').hidden = true;
  });

  document.addEventListener('click', (e) => {
    const trainBtn = e.target.closest('[data-train]');
    if (trainBtn) {
      loadTrain(trainBtn.dataset.train);
      return;
    }
    const stBtn = e.target.closest('[data-station]');
    if (stBtn) {
      $('results').hidden = true;
      renderBoardFor({ code: stBtn.dataset.station, name: stBtn.dataset.stationName || stBtn.dataset.station });
      return;
    }
    if (!e.target.closest('.hero')) $('results').hidden = true;
  });

  document.querySelectorAll('.tab').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('is-on', x === b));
      state.board.tab = b.dataset.tab;
      renderBoard();
    });
  });

  document.querySelectorAll('.vpill').forEach((b) => {
    b.addEventListener('click', () => setView(b.dataset.view));
  });

  document.querySelectorAll('.navitem').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('.navitem').forEach((x) => x.classList.toggle('is-on', x === b));
      const target = $(b.dataset.jump);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  });

  $('delayDown').addEventListener('click', () => setDelay(state.delay - 15));
  $('delayUp').addEventListener('click', () => setDelay(state.delay + 15));
  $('delayReset').addEventListener('click', () => setDelay(0));
  $('clockNow').addEventListener('click', () => {
    state.freeze = false;
    $('freeze').checked = false;
    $('clock').value = istNowValue();
    tick();
  });
  $('freeze').addEventListener('change', (e) => {
    state.freeze = e.target.checked;
    if (state.freeze && !$('clock').value) $('clock').value = istNowValue();
    tick();
  });
  $('clock').addEventListener('change', () => {
    state.freeze = true;
    $('freeze').checked = true;
    tick();
  });

  $('follow').addEventListener('change', (e) => { if (e.target.checked) startFollow(); else stopFollow(); });
  $('followChip').addEventListener('click', () => {
    const next = !live.on;
    $('follow').checked = next;
    if (next) startFollow(); else stopFollow();
  });
}

function istNowValue() {
  const now = new Date();
  const ist = new Date(now.getTime() + (330 + now.getTimezoneOffset()) * 60000);
  return `${String(ist.getHours()).padStart(2, '0')}:${String(ist.getMinutes()).padStart(2, '0')}`;
}

async function boot() {
  sceneInit();
  wire();
  $('clock').value = istNowValue();

  try {
    const meta = await api('/meta');
    $('datasetDate').textContent = `the timetable effective ${meta.data_date}`;
    $('datasetLead').textContent =
      `This is a scheduled position from the ${meta.data_date} timetable, not live data.`;
    $('licence').textContent = `${meta.licence_name} · ${meta.licence_url}`;
    $('attribution').textContent = meta.attribution || ATTRIBUTION_FALLBACK;
    $('datasetChip').textContent = `${meta.data_date} · ${meta.trains.toLocaleString()} trains`;
  } catch (err) {
    $('datasetChip').textContent = 'timetable';
    $('attribution').textContent = ATTRIBUTION_FALLBACK;
  }

  // start on a train that is actually out on the line at this hour, so the
  // page opens with the scene doing what it is for
  let chosen = null;
  for (const n of DEFAULT_TRAINS) {
    try {
      const p = await api(`/trains/${n}/position`);
      if (p && p.running) { chosen = n; break; }
    } catch (err) { /* keep looking */ }
  }
  await loadTrain(chosen || DEFAULT_TRAINS[0], { silent: true });
  $('clockChip').textContent = clockText(pageClockMinutes());

  clearInterval(state.timer);
  state.timer = setInterval(tick, 10000);
  setInterval(() => {
    if (!state.freeze) $('clockChip').textContent = clockText(pageClockMinutes());
  }, 1000);
}

boot();
