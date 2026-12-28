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
 * The 3D view is a real WebGL scene (ui/scene3d.js, three.js vendored next to
 * it). This file only feeds it: the route, and the position the API returned.
 * The scene never computes a position of its own, and it says on screen what
 * is real (station coordinates, the timetable's line) and what is scenery.
 */

const View3D = {
  ready: false,
  mode: 'chase',
  pendingRoute: null,
  pendingPosition: null,
};

function sceneInit() {
  const canvas = $('sceneCanvas');
  if (!window.RailScene3D) return;   // boot() retries once the module is in
  window.RailScene3D.init(canvas, (p) => {
    const card = $('trainCard');
    if (!card) return;
    if (!p.visible || View3D.mode === 'map') {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    card.style.left = `${p.x}px`;
    card.style.top = `${p.y}px`;
  });
  View3D.ready = true;
  if (View3D.pendingRoute) sceneSetRoute(View3D.pendingRoute);
  if (View3D.pendingPosition) sceneSetTrain(View3D.pendingPosition);
}

function sceneSetRoute(train) {
  if (!View3D.ready) { View3D.pendingRoute = train; return; }
  window.RailScene3D.setRoute(train);
  View3D.pendingRoute = null;
}

function sceneSetTrain(position) {
  if (!View3D.ready) { View3D.pendingPosition = position; return; }
  window.RailScene3D.setTrain(position);
  View3D.pendingPosition = null;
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
  if (View3D.mode !== 'map' || !state.map || !state.train) return;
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
  View3D.mode = mode;
  document.querySelectorAll('.vpill').forEach((b) => {
    b.classList.toggle('is-on', b.dataset.view === mode);
  });
  const isMap = mode === 'map';
  $('map').hidden = !isMap;
  $('sceneCanvas').style.display = isMap ? 'none' : 'block';
  if (isMap) {
    $('trainCard').hidden = true;
    initMap();
    renderMap();
    return;
  }
  if (View3D.ready) {
    window.RailScene3D.resize();
    window.RailScene3D.setMode(mode);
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

  // deep link: ?view=cab|chase|flyby|night|map, and ?delay=N
  const params = new URLSearchParams(location.search);
  const view = params.get('view');
  if (view && ['cab', 'chase', 'flyby', 'night', 'map'].includes(view)) setView(view);
  const d = Number(params.get('delay'));
  if (Number.isFinite(d) && d !== 0) setDelay(d);

  clearInterval(state.timer);
  state.timer = setInterval(tick, 10000);
  setInterval(() => {
    if (!state.freeze) $('clockChip').textContent = clockText(pageClockMinutes());
  }, 1000);
}

boot();
