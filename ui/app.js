/* RailTrace: one train, on its route, in 3D.
 *
 * Every number on this page comes from the API: the route and timings from
 * GET /trains/{number}, the position, the next stop and the ETAs from
 * GET /trains/{number}/position, the dataset facts from GET /meta. The page
 * never invents a number, and nothing here claims a train is running: there is
 * no feed.
 *
 * The one live signal is Follow me: this device's own location, when the
 * visitor switches it on. It never leaves the tab.
 */

const ATTRIBUTION_FALLBACK =
  'The dataset attribution is served by GET /meta and could not be read just now. '
  + 'This is an unofficial project, not endorsed by the data provider.';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const round1 = (n) => Math.round(n * 10) / 10;
const rad = (d) => (d * Math.PI) / 180;

const state = {
  train: null,
  position: null,
  clockMode: 'now',     // 'now' | 'at'
  clockMin: 0,          // minutes since midnight, in 'at' mode
  clockAt: 0,           // when 'at' mode was set, so it keeps playing forward
  timer: null,
  searchSeq: 0,
  dots: [],
  builtFor: null,
  nextStop: null,
};

/* ------------------------------------------------------------------ clock */

function istMinutesNow() {
  const now = new Date();
  const ist = new Date(now.getTime() + (330 + now.getTimezoneOffset()) * 60000);
  return ist.getHours() * 60 + ist.getMinutes() + ist.getSeconds() / 60;
}

function clockMinutesOf(hhmm) {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function clockText(minutes) {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/* The clock the page is showing. It is the real one until a stop is clicked;
 * after that it plays forward from the time that stop is reached, so the halt
 * at that stop can be watched. */
function pageClockMinutes() {
  if (state.clockMode === 'now') return istMinutesNow();
  return state.clockMin + (Date.now() - state.clockAt) / 60000;
}

function setClockAt(minutes) {
  state.clockMode = 'at';
  state.clockMin = ((minutes % 1440) + 1440) % 1440;
  state.clockAt = Date.now();
}

function originDepartureMinute() {
  if (!state.train) return 0;
  const first = state.train.stops[0];
  return clockMinutesOf(first.departure || first.arrival || '00:00');
}

/* --------------------------------------------------------------- follow me */

const LIVE_NEAR_KM = 5;
const LIVE_MAX_ACCURACY_M = 1500;
const LIVE_STALE_MS = 45000;
const LIVE_WAIT_MS = 25000;

const live = { on: false, watchId: null, fix: null, error: '', askedAt: 0 };

function placedStops() {
  return state.train ? state.train.stops.filter((s) => s.latitude != null && s.longitude != null) : [];
}

/* Nearest point on the route line, leg by leg, in a local flat projection. */
function projectOnRoute(lat, lon, stops) {
  if (stops.length < 2) return null;
  const ky = 110.574;
  const kx = 111.320 * Math.cos(rad(lat));
  let best = null;
  for (let i = 0; i + 1 < stops.length; i += 1) {
    const a = stops[i]; const b = stops[i + 1];
    const ax = a.longitude * kx; const ay = a.latitude * ky;
    const dx = b.longitude * kx - ax; const dy = b.latitude * ky - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((lon * kx - ax) * dx + (lat * ky - ay) * dy) / len2;
    t = Math.min(1, Math.max(0, t));
    const offset = Math.hypot(lon * kx - (ax + t * dx), lat * ky - (ay + t * dy));
    if (!best || offset < best.offsetKm) {
      best = { segIndex: i, fraction: t, offsetKm: offset };
    }
  }
  return best;
}

function assessLive() {
  if (!live.on) return { status: 'off' };
  if (live.error) return { status: live.error };
  if (!state.train) return { status: 'no_train' };
  if (!live.fix) return { status: Date.now() - live.askedAt > LIVE_WAIT_MS ? 'timeout' : 'asking' };
  const age = Date.now() - live.fix.t;
  if (live.fix.accuracy > LIVE_MAX_ACCURACY_M) return { status: 'weak' };
  if (age > LIVE_STALE_MS) return { status: 'stale' };
  const proj = projectOnRoute(live.fix.lat, live.fix.lon, placedStops());
  if (!proj) return { status: 'no_route' };
  if (proj.offsetKm > LIVE_NEAR_KM) return { status: 'off_route' };
  return { status: 'live', proj };
}

function livePosition(proj) {
  const stops = placedStops();
  const from = stops[proj.segIndex];
  const to = stops[proj.segIndex + 1];
  const total = state.train.stops[state.train.stops.length - 1].distance_km || 1;
  const f = proj.fraction;
  const distance = from.distance_km + f * (to.distance_km - from.distance_km);
  const legMin = Math.max(1, (to.arrival_minute ?? 0) - (from.departure_minute ?? 0));
  return {
    running: true,
    status: 'live',
    live: true,
    leg: {
      number: proj.segIndex + 1,
      from: stopView(from),
      to: stopView(to),
      fraction: f,
    },
    position: { latitude: from.latitude + f * (to.latitude - from.latitude), longitude: from.longitude + f * (to.longitude - from.longitude) },
    distance_from_origin_km: round1(distance),
    remaining_distance_km: round1(total - distance),
    total_distance_km: total,
    next_station: {
      name: to.station_name,
      code: to.station_code,
      expected: to.arrival,
      eta_minutes: Math.max(0, Math.round(legMin * (1 - f))),
    },
  };
}

function stopView(s) {
  return {
    seq: s.seq, code: s.station_code, name: s.station_name,
    latitude: s.latitude, longitude: s.longitude, distance_km: s.distance_km,
  };
}

function onFix(pos) {
  live.fix = { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy, t: Date.now() };
  refreshPosition();
}

function onFixError(err) {
  live.error = err.code === 1 ? 'denied' : err.code === 3 ? 'timeout' : 'unavailable';
  renderPosition();
}

function startFollow() {
  live.on = true;
  live.error = '';
  live.fix = null;
  live.askedAt = Date.now();
  $('followBtn').setAttribute('aria-pressed', 'true');
  renderPosition();
  if (!navigator.geolocation) { live.error = 'unavailable'; renderPosition(); return; }
  live.watchId = navigator.geolocation.watchPosition(onFix, onFixError, {
    enableHighAccuracy: true, maximumAge: 15000, timeout: 20000,
  });
}

function stopFollow() {
  live.on = false;
  live.error = '';
  live.fix = null;
  if (live.watchId != null) navigator.geolocation.clearWatch(live.watchId);
  live.watchId = null;
  $('followBtn').setAttribute('aria-pressed', 'false');
  refreshPosition();
}

/* ------------------------------------------------------------------- data */

const DEFAULT_TRAINS = ['12137', '12951', '12621', '12301', '12615', '12002', '12841', '12925'];

async function api(path) {
  const res = await fetch(path);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error((body && body.error && body.error.message) || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

async function loadTrain(number) {
  const num = String(number || '').trim().toUpperCase();
  if (!num) return;
  try {
    const train = await api(`/trains/${num}`);
    state.train = train;
    state.builtFor = null;
    $('results').hidden = true;
    $('q').value = '';
    if (window.RailScene3D) window.RailScene3D.setRoute(train);
    await refreshPosition();
  } catch (err) {
    showSearchMessage(err.message || 'That train is not in the timetable.');
  }
}

async function refreshPosition() {
  if (!state.train) return;
  const a = assessLive();
  if (a.status === 'live') {
    state.position = livePosition(a.proj);
    renderAll();
    return;
  }
  const q = new URLSearchParams();
  if (state.clockMode === 'at') q.set('at', clockText(pageClockMinutes()));
  try {
    const p = await api(`/trains/${state.train.number}/position?${q.toString()}`);
    state.position = p;
    renderAll();
  } catch (err) {
    $('jFacts').textContent = err.message || 'The position could not be read.';
  }
}

/* --------------------------------------------------------------- render */

/* Index of the stop the train is at, or the stop it last left. */
function currentStopIndex(p) {
  if (!state.train || !p || !p.leg) return 0;
  const stops = state.train.stops;
  const code = p.leg.from && p.leg.from.code;
  const i = stops.findIndex((s) => s.station_code === code);
  if (i >= 0) return i;
  return Math.max(0, Math.min(stops.length - 1, (p.leg.number || 1) - 1));
}

function renderAll() {
  renderJourney();
  renderPosition();
  renderScene();
}

/* Stops are spaced evenly along the bar rather than by distance: the early
 * stops of a long run are often a few kilometres apart, and distance spacing
 * piles them into one corner. The number of dots is capped so a 60-stop run
 * still reads on a phone. */
const MAX_DOTS = 18;

function renderJourney() {
  const train = state.train;
  if (!train) return;
  const stops = train.stops;
  const p = state.position;
  const cur = currentStopIndex(p);
  const next = Math.min(stops.length - 1, cur + 1);

  $('jFrom').textContent = stops[cur].station_name.trim();
  $('jTo').textContent = stops[next].station_name.trim();

  const n = stops.length;
  const pct = (i) => (n < 2 ? 0 : (i / (n - 1)) * 100);

  const fracAlong = p && p.status === 'at_station' ? 0 : (p && p.leg ? p.leg.fraction || 0 : 0);
  const progress = Math.max(0, Math.min(100, pct(cur + fracAlong)));
  $('trackDone').style.width = `${progress}%`;
  $('trackTrain').style.left = `${progress}%`;

  const step = Math.max(1, Math.ceil((n - 1) / (MAX_DOTS - 1)));
  const show = new Set();
  for (let i = 0; i < n; i += step) show.add(i);
  show.add(n - 1); show.add(cur); show.add(next);

  const dots = $('trackDots');
  dots.innerHTML = '';
  [...show].sort((a, b) => a - b).forEach((i) => {
    const s = stops[i];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tdot' + (i < cur ? ' done' : '') + (i === cur ? ' here' : '');
    b.style.left = `${pct(i)}%`;
    const when = s.arrival || s.departure || '';
    b.title = `${s.station_name.trim()} · scheduled ${when}${s.halt_minutes ? ` · ${s.halt_minutes} min halt` : ''}`;
    b.setAttribute('aria-label', `Watch the train at ${s.station_name.trim()}`);
    b.addEventListener('click', () => watchStop(i));
    dots.appendChild(b);
  });

  renderTrackLabels(cur, next, pct);
}

/* Jump the page clock to the moment this stop is reached, so the halt and the
 * departure that follows can be watched. It is still the timetable's time. */
function watchStop(i) {
  const s = state.train && state.train.stops[i];
  if (!s) return;
  const minute = s.arrival_minute != null ? s.arrival_minute : s.departure_minute;
  if (minute == null) return;
  setClockAt(originDepartureMinute() + minute + 0.02);
  if (window.RailScene3D) window.RailScene3D.setRoute(state.train);
  refreshPosition();
}

function renderTrackLabels(cur, next, pct) {
  const stops = state.train.stops;
  const last = stops.length - 1;
  const want = [];
  const add = (i, cls) => {
    if (i < 0 || i > last) return;
    const at = pct(i);
    if (want.some((w) => Math.abs(w.at - at) < 14)) return;
    want.push({ i, cls, at });
  };
  add(cur, 'here');
  add(next, 'next');
  add(0, 'start');
  add(last, 'end');
  $('trackLabels').innerHTML = want.map((w) => (
    `<span class="tlabel ${w.cls}" style="left:${w.at}%">${esc(stops[w.i].station_name.trim())}</span>`
  )).join('');
}

function renderPosition() {
  const p = state.position;
  const train = state.train;
  const a = assessLive();
  const fine = $('fine');
  const fineText = $('fineText');

  if (a.status === 'live') {
    fine.classList.add('live');
    fineText.textContent = 'Live from this device: your own location, matched to the route. Not the timetable, not Indian Railways.';
  } else {
    fine.classList.remove('live');
    fineText.textContent = a.status === 'off'
      ? 'Scheduled position from the timetable.'
      : LIVE_NOTE[a.status] || 'Scheduled position from the timetable.';
  }

  if (!train || !p) { $('jFacts').textContent = '-'; return; }

  const stops = train.stops;
  const cur = currentStopIndex(p);
  const facts = [];

  if (p.status === 'at_station') {
    const s = stops[cur];
    const left = Math.max(0, Math.ceil((s.departure_minute ?? 0) - (p.elapsed_minutes ?? 0)));
    const halt = s.halt_minutes;
    facts.push(`Standing at ${s.station_name.trim()}`);
    facts.push(`departs ${s.departure || '-'}`);
    if (halt) facts.push(left > 0 ? `${left} of ${halt} min halt` : `${halt} min halt`);
  } else if (p.running && p.next_station) {
    const ns = p.next_station;
    facts.push(`next ${ns.name.trim()} ${ns.expected || ns.scheduled}`);
    if (ns.eta_minutes != null) facts.push(`in ${ns.eta_minutes} min`);
    if (p.remaining_distance_km != null) facts.push(`${Math.round(p.remaining_distance_km)} km to go`);
  } else if (!p.running) {
    facts.push(p.message || 'This train is not running at this time.');
  }

  facts.push(`${clockText(pageClockMinutes())} IST`);
  $('jFacts').textContent = facts.join(' · ');
}

const LIVE_NOTE = {
  asking: 'Follow me is on: waiting for this device\u2019s location. The scheduled position is showing meanwhile.',
  no_train: 'Follow me is on. Pick a train and this device\u2019s position is matched to its route.',
  no_route: 'This train has no mapped route, so a device position cannot be placed on it. Showing the scheduled position.',
  off_route: 'This device is too far from the route, so its location is not used. Showing the scheduled position.',
  stale: 'The last location from this device is too old to place the train. Showing the scheduled position.',
  weak: 'This device\u2019s location is too vague to place a train on a line. Showing the scheduled position.',
  denied: 'Location permission was denied, so Follow me cannot work. The scheduled position is unaffected.',
  unavailable: 'This browser will not give a location here. The scheduled position is unaffected.',
  timeout: 'No location from this device yet. Showing the scheduled position.',
};

/* ---------------------------------------------------------------- scene */

function renderScene() {
  const train = state.train;
  const p = state.position;
  if (!train || !p || !window.RailScene3D) return;
  window.RailScene3D.setTrain(p);
  const cur = currentStopIndex(p);
  const nx = train.stops[Math.min(train.stops.length - 1, cur + 1)];
  state.nextStop = nx && nx !== train.stops[cur]
    ? { name: nx.station_name.trim(), code: nx.station_code, time: nx.arrival || nx.departure || '' }
    : null;
  window.RailScene3D.setNextStation(nx && nx !== train.stops[cur]
    ? { lat: nx.latitude, lon: nx.longitude, name: nx.station_name.trim(), code: nx.station_code }
    : null);
  $('tagNum').textContent = train.number;
  $('tagName').textContent = train.name.trim();
  $('tagNum').parentNode.hidden = false;
}

function onSceneFrame(frame) {
  const tag = $('trainTag');
  const pin = $('stationPin');

  if (frame && frame.train && frame.train.visible) {
    tag.style.transform = `translate(${frame.train.x}px, ${frame.train.y}px) translate(-50%, -130%)`;
  } else {
    tag.style.transform = 'translate(-9999px, -9999px)';
  }

  // the pin rides over the next stop when that stop is in view; when it is
  // beyond the view (usually: the next stop is kilometres ahead) it docks under
  // the top bar, so the name is always readable
  const nx = state.nextStop;
  if (nx && frame && frame.pin) {
    pin.hidden = false;
    if (frame.pin.visible) {
      pin.classList.remove('docked');
      pin.style.transform = `translate(${frame.pin.x}px, ${frame.pin.y}px) translate(-50%, -100%)`;
    } else {
      pin.classList.add('docked');
      const r = $('scene').getBoundingClientRect();
      pin.style.transform = `translate(${r.width / 2}px, 16px) translate(-50%, 0)`;
    }
    $('pinName').textContent = nx.name;
    $('pinSub').textContent = nx.time ? `NEXT STOP \u00b7 ${nx.time}` : 'NEXT STOP';
  } else {
    pin.hidden = true;
  }
}

function sceneInit() {
  const canvas = $('sceneCanvas');
  if (!window.RailScene3D || !canvas) return false;
  window.RailScene3D.init(canvas, onSceneFrame);
  return true;
}

/* --------------------------------------------------------------- search */

function showSearchMessage(msg) {
  const box = $('results');
  box.hidden = false;
  box.innerHTML = `<div class="rempty">${esc(msg)}</div>`;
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
    const rows = [];
    (trains.results || []).slice(0, 7).forEach((r) => rows.push(
      `<button class="ritem" data-train="${esc(r.number)}"><b>${esc(r.number)}</b>`
      + `<span>${esc(r.name.trim())}</span>`
      + `<span class="rmeta">${esc(r.origin.name.trim())} → ${esc(r.destination.name.trim())}</span></button>`,
    ));
    (stations.stations || []).slice(0, 4).forEach((s) => rows.push(
      `<button class="ritem" data-station="${esc(s.code)}"><b>${esc(s.code)}</b>`
      + `<span>${esc(s.name.trim())}</span><span class="rmeta">station</span></button>`,
    ));
    if (!rows.length) { showSearchMessage(`Nothing in the timetable matches "${term}".`); return; }
    const box = $('results');
    box.hidden = false;
    box.innerHTML = rows.join('');
  } catch (err) {
    showSearchMessage('The search failed. Is the API running?');
  }
}

/* A station search shows the trains that call there; picking one loads it. */
async function stationTrains(code) {
  try {
    const data = await api(`/stations/${encodeURIComponent(code)}`);
    const list = (data.trains || []).slice(0, 8);
    if (!list.length) { showSearchMessage(`No trains at ${code} in this snapshot.`); return; }
    $('results').hidden = false;
    $('results').innerHTML = `<div class="rgroup">${esc(data.name || code)} · scheduled</div>`
      + list.map((t) => `<button class="ritem" data-train="${esc(t.number)}"><b>${esc(t.number)}</b>`
        + `<span>${esc((t.name || '').trim())}</span>`
        + `<span class="rmeta">${esc(t.departure || t.arrival || '')}</span></button>`).join('');
  } catch (err) {
    showSearchMessage(err.message || 'That station could not be read.');
  }
}

/* ------------------------------------------------------------------ wire */

function wire() {
  $('searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('q').value.trim();
    if (!v) return;
    if (/^\d{4,5}[A-Z]?$/i.test(v)) loadTrain(v); else doSearch(v);
  });

  $('q').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const v = e.target.value;
    searchTimer = setTimeout(() => doSearch(v), 180);
  });

  $('q').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { $('results').hidden = true; $('q').blur(); }
  });

  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-train]');
    if (t) { loadTrain(t.dataset.train); return; }
    const s = e.target.closest('[data-station]');
    if (s) { stationTrains(s.dataset.station); return; }
    if (!e.target.closest('.search')) $('results').hidden = true;
  });

  $('followBtn').addEventListener('click', () => { if (live.on) stopFollow(); else startFollow(); });

  setTimeout(() => $('hint').classList.add('gone'), 6000);
}

/* ------------------------------------------------------------------ boot */

async function boot() {
  wire();

  const params = new URLSearchParams(location.search);
  const at = params.get('at');
  if (at && /^\d{1,2}:\d{2}$/.test(at)) setClockAt(clockMinutesOf(at));

  let sceneReady = sceneInit();
  if (!sceneReady) {
    // the module may not have run yet; try once more before giving up
    await new Promise((r) => setTimeout(r, 120));
    sceneReady = sceneInit();
  }

  try {
    const meta = await api('/meta');
    $('datasetLead').textContent = `A scheduled position from the ${meta.data_date} timetable, not live data.`;
    $('licence').textContent = `${meta.licence_name} · ${meta.licence_url}`;
    $('attribution').textContent = meta.attribution || ATTRIBUTION_FALLBACK;
    $('datasetChip').textContent = `${meta.data_date} · ${Number(meta.trains).toLocaleString()} trains`;
  } catch (err) {
    $('datasetChip').textContent = 'timetable';
    $('attribution').textContent = ATTRIBUTION_FALLBACK;
  }

  let chosen = params.get('train');
  if (!chosen) {
    for (const n of DEFAULT_TRAINS) {
      try {
        const p = await api(`/trains/${n}/position`);
        if (p && p.running) { chosen = n; break; }
      } catch (err) { /* keep looking */ }
    }
  }
  await loadTrain(chosen || DEFAULT_TRAINS[0]);

  clearInterval(state.timer);
  state.timer = setInterval(refreshPosition, 10000);
  // keep the clock line and the scene's own motion honest between polls
  setInterval(() => { if (state.train && state.position) renderPosition(); }, 5000);
}

boot();
