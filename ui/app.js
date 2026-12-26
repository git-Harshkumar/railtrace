/* RailTrace UI.
 *
 * Everything numeric on this page comes from the API: the route and timings from
 * GET /trains/{number}, and the position, next station and ETAs from
 * GET /trains/{number}/position. The page never computes a position itself, so
 * what you read in the panel is exactly what the API returned.
 *
 * Both views draw the route stop to stop, in the order the timetable lists them.
 * That is not track geometry: this dataset has station coordinates and distances,
 * nothing about the rails in between. The 3D view is the same line on a tilted
 * map that follows the train; the buildings you see around it come from the map's
 * own vector tiles, not from anything here.
 */

const ATTRIBUTION_FALLBACK =
  'Ministry of Railways, 2017, Indian Railways Time Table for trains available for ' +
  'reservation as on 01.11.2017, Open Government Data Platform India, 24/01, ' +
  'https://www.data.gov.in/catalog/indian-railways-train-time-table. Published under ' +
  'Government Open Data Licence - India (GODL): https://www.data.gov.in/Godl. ' +
  'Unofficial project, not endorsed by the data provider.';

const MAP3D_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const PITCH = 60;
const ZOOM3D = 14.4;

const state = {
  train: null,
  delay: 0,
  freeze: false,
  position: null,
  view: '2d',
  timer: null,
  map: null,          // Leaflet
  routeLayer: null,
  doneLine: null,
  legLine: null,
  stopMarkers: new Map(),
  trainMarker: null,
  map3d: null,        // MapLibre
  map3dReady: false,
  map3dCentred: false,
  marker3d: null,
  bearing: 0,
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
  off: 'The position is scheduled: it comes from the 2017 timetable and the clock. If you are on '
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
      best = { segIndex: i, fraction: t, offsetKm: offset, point: { latitude: (ay + t * dy) / ky, longitude: (ax + t * dx) / kx } };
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

/* Turn the projection into the same shape the API returns, so the panel, both
 * maps and the route list keep working on one object. Distance along the route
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
  // minutes since the origin departure: the clock minus the departure time,
  // moved to whichever day of the run is nearest the live point
  const originDep = clockMinutesOf(all[0].departure || all[0].arrival || '00:00');
  const sinceOrigin = clock - originDep;
  const elapsedNow = sinceOrigin + 1440 * Math.round((schedElapsed - sinceOrigin) / 1440);
  // comparing with the timetable only means something if it has a run going at
  // this clock time; at 04:00 for a train that leaves at 17:00 there is nothing
  // to compare with, and inventing a delay would be worse than saying so
  const duration = all[all.length - 1].arrival_minute;
  const scheduledNow = elapsedNow >= 0 && elapsedNow <= duration;
  const implied = scheduledNow ? Math.round(schedElapsed - elapsedNow) : null;

  // arrival_minute counts from the origin departure, so the clock time is
  // the departure time plus it; the day falls out of the same sum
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
  $('panel').classList.toggle('live', a.status === 'live');
  const tag = document.querySelector('.brand .tag');
  if (tag) {
    tag.textContent = a.status === 'live'
      ? 'position from this device, not from the railway'
      : 'scheduled positions, not live tracking';
  }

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

  // the delay slider shifts the schedule, and while the device is the train
  // there is no schedule to shift, so it says so instead of doing nothing
  const delayControl = $('delay').closest('.control');
  const off = a.status === 'live';
  delayControl.classList.toggle('is-off', off);
  $('delay').disabled = off;
  ['delayDown', 'delayUp', 'delayReset'].forEach((id) => { $(id).disabled = off; });
  delayControl.title = off ? 'Not used while the position comes from this device' : '';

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


const $ = (id) => document.getElementById(id);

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

/* ---------------------------------------------------------------- 2D map */

function initMap() {
  state.map = L.map('map', { zoomControl: true });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(state.map);
  state.routeLayer = L.layerGroup().addTo(state.map);
  state.map.setView([22.5, 79], 4);
}

function drawRoute(train) {
  state.routeLayer.clearLayers();
  state.stopMarkers.clear();
  state.trainMarker = null;
  state.doneLine = null;
  state.legLine = null;

  const placed = train.stops.filter((s) => s.latitude != null && s.longitude != null);
  if (placed.length > 1) {
    L.polyline(placed.map((s) => [s.latitude, s.longitude]), {
      color: '#5f7f96', weight: 2, opacity: 0.55,
    }).addTo(state.routeLayer);           // station to station, not track geometry
  }

  train.stops.forEach((s) => {
    if (s.latitude == null || s.longitude == null) return;
    const marker = L.circleMarker([s.latitude, s.longitude], {
      radius: 4, className: 'stop-dot', color: '#6b879c', weight: 1.5,
      fillColor: '#0f1720', fillOpacity: 1,
    }).addTo(state.routeLayer);
    const times = [
      s.arrival ? `arr ${s.arrival}${s.arrival_day > 1 ? ` (day ${s.arrival_day})` : ''}` : null,
      s.departure ? `dep ${s.departure}${s.departure_day > 1 ? ` (day ${s.departure_day})` : ''}` : null,
    ].filter(Boolean).join(' · ');
    marker.bindPopup(`<strong>${s.station_name}</strong> (${s.station_code})<br>${times}<br>${s.distance_km} km from origin`);
    state.stopMarkers.set(s.seq, marker);
  });

  const bounds = L.latLngBounds(placed.map((s) => [s.latitude, s.longitude]));
  if (bounds.isValid()) state.map.fitBounds(bounds, { padding: [28, 28] });
}

function drawProgress2d(position) {
  if (!state.train || !state.map) return;
  const p = position.position;
  const stops = state.train.stops.filter((s) => s.latitude != null && s.longitude != null);
  if (!p || p.latitude == null) return;

  const done = stops.filter((s) => s.distance_km <= position.distance_from_origin_km)
    .map((s) => [s.latitude, s.longitude]);
  done.push([p.latitude, p.longitude]);

  if (!state.doneLine) {
    state.doneLine = L.polyline(done, { color: '#35c28b', weight: 3, opacity: 0.95 }).addTo(state.routeLayer);
  } else {
    state.doneLine.setLatLngs(done);
  }

  const from = position.leg?.from;
  const to = position.leg?.to;
  if (from && to && from.latitude != null && to.latitude != null && position.status !== 'at_station') {
    const pts = [[from.latitude, from.longitude], [p.latitude, p.longitude], [to.latitude, to.longitude]];
    if (!state.legLine) {
      state.legLine = L.polyline(pts, { color: '#7ef0bb', weight: 4, opacity: 0.9 }).addTo(state.routeLayer);
    } else {
      state.legLine.setLatLngs(pts);
    }
  } else if (state.legLine) {
    state.legLine.setLatLngs([]);
  }

  if ($('follow2d').checked) state.map.panTo([p.latitude, p.longitude], { animate: true, duration: 0.6 });
}

function moveTrain(position) {
  if (!state.trainMarker) {
    const icon = L.divIcon({
      className: 'train-icon',
      html: '<div class="train-marker"></div>',
      iconSize: [18, 18], iconAnchor: [9, 9],
    });
    state.trainMarker = L.marker([0, 0], { icon, zIndexOffset: 1000 }).addTo(state.map);
  }
  const p = position.position;
  if (!p || p.latitude == null || p.longitude == null) {
    state.trainMarker.setOpacity(0);
    return;
  }
  state.trainMarker.setOpacity(1);
  state.trainMarker.setLatLng([p.latitude, p.longitude]);
  const el = state.trainMarker.getElement();
  if (el) el.classList.toggle('is-live', !!position.live);
  state.trainMarker.bindPopup(
    `${state.train.number} ${state.train.name}<br>` +
    (position.live ? '<strong>live from this device</strong><br>' : '') +
    `${position.distance_from_origin_km} km from origin` +
    (position.delay_minutes ? `<br>${position.delay_minutes > 0 ? '+' : ''}${position.delay_minutes} min` : ''));
}

/* ---------------------------------------------------------------- 3D view */

function bearingBetween(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0]))
          - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function init3d() {
  if (state.map3d) return;
  const el = $('map3d');
  el.hidden = false;
  state.map3d = new maplibregl.Map({
    container: 'map3d',
    style: MAP3D_STYLE,
    center: [78.0, 22.0],
    zoom: 6,
    pitch: PITCH,
    bearing: 0,
    attributionControl: false,
    antialias: true,
  });
  state.map3d.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
  state.map3d.addControl(new maplibregl.AttributionControl({
    compact: true,
    customAttribution: '© OpenStreetMap contributors · © OpenFreeMap · Ministry of Railways (GODL)',
  }));

  state.map3d.on('load', () => {
    // the style's 3D buildings layer reads render_height, which some tiles do not
    // carry; fall back to a low block so towns still read as 3D under the tilt
    for (const layer of state.map3d.getStyle().layers || []) {
      if (layer.type === 'fill-extrusion' && layer.source === 'openmaptiles') {
        state.map3d.setPaintProperty(layer.id, 'fill-extrusion-height',
          ['coalesce', ['get', 'render_height'], 12]);
        state.map3d.setPaintProperty(layer.id, 'fill-extrusion-base',
          ['coalesce', ['get', 'render_min_height'], 0]);
      }
    }
    const empty = { type: 'FeatureCollection', features: [] };
    state.map3d.addSource('route', { type: 'geojson', data: empty });
    state.map3d.addSource('done', { type: 'geojson', data: empty });
    state.map3d.addSource('leg', { type: 'geojson', data: empty });
    state.map3d.addSource('stops', { type: 'geojson', data: empty });

    // under the labels, so street names stay readable over the buildings
    const firstSymbol = (state.map3d.getStyle().layers || []).find((l) => l.type === 'symbol');
    const before = firstSymbol ? firstSymbol.id : undefined;

    state.map3d.addLayer({
      id: 'route-line', type: 'line', source: 'route',
      paint: { 'line-color': '#8fb0c6', 'line-width': 2, 'line-opacity': 0.75 },
    }, before);
    state.map3d.addLayer({
      id: 'done-line', type: 'line', source: 'done',
      paint: { 'line-color': '#35c28b', 'line-width': 5 },
    }, before);
    state.map3d.addLayer({
      id: 'leg-line', type: 'line', source: 'leg',
      paint: { 'line-color': '#9dffcb', 'line-width': 6 },
    }, before);
    state.map3d.addLayer({
      id: 'stop-circles', type: 'circle', source: 'stops',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 2.5, 14, 5],
        'circle-color': '#0f1720',
        'circle-stroke-color': '#9db9cc',
        'circle-stroke-width': 1.5,
      },
    }, before);

    const el3 = document.createElement('div');
    el3.className = 'train-3d';
    el3.innerHTML = '<div class="train-3d-dot"></div><div class="train-3d-nose"></div>';
    state.marker3d = new maplibregl.Marker({ element: el3, anchor: 'center' })
      .setLngLat([78.0, 22.0])
      .addTo(state.map3d);

    state.map3dReady = true;
    if (state.position) update3d(state.position);
  });
}

function lineFeature(coords) {
  return { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: {} };
}

function update3d(position) {
  if (!state.map3dReady || !state.train) return;
  const stops = state.train.stops.filter((s) => s.latitude != null && s.longitude != null);
  const routeCoords = stops.map((s) => [s.longitude, s.latitude]);
  const p = position.position;

  state.map3d.getSource('route').setData({
    type: 'FeatureCollection', features: routeCoords.length > 1 ? [lineFeature(routeCoords)] : [],
  });
  state.map3d.getSource('stops').setData({
    type: 'FeatureCollection',
    features: stops.map((s) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [s.longitude, s.latitude] },
      properties: { code: s.station_code },
    })),
  });

  if (!p || p.latitude == null) {
    state.marker3d.getElement().style.opacity = '0';
    state.map3d.getSource('done').setData({ type: 'FeatureCollection', features: [] });
    state.map3d.getSource('leg').setData({ type: 'FeatureCollection', features: [] });
    return;
  }

  state.marker3d.getElement().style.opacity = '1';
  state.marker3d.getElement().classList.toggle('is-live', !!position.live);
  state.marker3d.setLngLat([p.longitude, p.latitude]);

  const done = stops.filter((s) => s.distance_km <= position.distance_from_origin_km)
    .map((s) => [s.longitude, s.latitude]);
  done.push([p.longitude, p.latitude]);
  state.map3d.getSource('done').setData({
    type: 'FeatureCollection', features: done.length > 1 ? [lineFeature(done)] : [],
  });

  const from = position.leg?.from;
  const to = position.leg?.to;
  if (from && to && from.latitude != null && to.latitude != null && position.status !== 'at_station') {
    state.map3d.getSource('leg').setData({
      type: 'FeatureCollection',
      features: [lineFeature([
        [from.longitude, from.latitude], [p.longitude, p.latitude], [to.longitude, to.latitude],
      ])],
    });
    state.bearing = bearingBetween([from.latitude, from.longitude], [to.latitude, to.longitude]);
  } else {
    state.map3d.getSource('leg').setData({ type: 'FeatureCollection', features: [] });
  }

  // the nose of the marker points where the train is heading, whatever the map bearing
  const nose = state.marker3d.getElement().querySelector('.train-3d-nose');
  if (nose) nose.style.transform = `rotate(${state.bearing - state.map3d.getBearing()}deg)`;

  const first = !state.map3dCentred;
  state.map3dCentred = true;
  state.map3d.easeTo({
    center: [p.longitude, p.latitude],
    bearing: state.bearing,
    pitch: PITCH,
    zoom: ZOOM3D,
    duration: first ? 0 : 900,
    essential: true,
  });
}

/* ---------------------------------------------------------------- route list */

function renderRoute(train, position) {
  const list = $('route');
  list.innerHTML = '';
  const nextSeq = position?.next_station?.seq ?? null;
  train.stops.forEach((s) => {
    const li = document.createElement('li');
    const time = s.arrival && s.departure && s.arrival !== s.departure
      ? `${s.arrival}<span class="c">→</span>${s.departure}`
      : (s.departure || s.arrival || '');
    const day = s.departure ? s.departure_day : s.arrival_day;
    li.innerHTML =
      `<span class="t">${time}${day > 1 ? `<span class="c"> d${day}</span>` : ''}</span>` +
      `<span>${s.station_name} <span class="c">${s.station_code}</span></span>` +
      `<span class="d">${s.distance_km} km</span>`;
    if (nextSeq != null) {
      if (s.seq < nextSeq) li.classList.add('passed');
      if (s.seq === nextSeq) li.classList.add('next');
    }
    li.addEventListener('click', () => {
      const m = state.stopMarkers.get(s.seq);
      if (m) {
        state.map.panTo(m.getLatLng());
        m.openPopup();
      }
    });
    list.appendChild(li);
  });
  $('stopCount').textContent = `· ${train.stop_count} stops · ${train.distance_km} km`;
}

/* ---------------------------------------------------------------- panel */

function setChip(position) {
  const chip = $('chip');
  chip.hidden = false;
  const d = position.delay_minutes;
  let text = 'ON SCHEDULE';
  let cls = 'ok';
  if (!position.running) {
    text = 'NOT RUNNING NOW';
    cls = 'idle';
  } else if (d > 0) {
    text = `+${d} MIN LATE`;
    cls = 'late';
  } else if (d < 0) {
    text = `${d} MIN EARLY`;
    cls = 'early';
  }
  chip.className = `chip ${cls}`;
  $('chipText').textContent = text;
}

function renderPanel(p) {
  $('clockShown').textContent = p.at.slice(11, 16);
  setChip(p);

  if (!p.running) {
    $('nextName').textContent = 'not running';
    $('nextCode').textContent = '';
    $('schedArr').textContent = '-';
    $('schedDay').textContent = '';
    $('expArr').textContent = '-';
    $('expDay').textContent = '';
    $('remaining').textContent = `${p.total_distance_km} km`;
    $('covered').textContent = 'whole journey ahead';
    $('status').textContent = p.message;
    $('progressFill').style.width = '0%';
    $('progressTrain').style.left = '0%';
    $('progressText').textContent = `0 of ${p.total_distance_km} km`;
    return;
  }

  const n = p.next_station;
  if (n) {
    $('nextName').textContent = n.name;
    $('nextCode').textContent = `${n.code} · ${n.eta_minutes} min away · ${n.distance_km} km from origin`;
    $('schedArr').textContent = n.scheduled;
    $('schedDay').textContent = `day ${n.scheduled_day}`;
    $('expArr').textContent = n.expected;
    $('expDay').textContent = `day ${n.expected_day}`;
  } else {
    $('nextName').textContent = 'arrived';
    $('nextCode').textContent = '';
    $('schedArr').textContent = '-';
    $('expArr').textContent = '-';
  }
  $('remaining').textContent = `${p.remaining_distance_km} km`;
  $('covered').textContent = `${p.distance_from_origin_km} of ${p.total_distance_km} km done`;

  const pct = p.total_distance_km ? (p.distance_from_origin_km / p.total_distance_km) * 100 : 0;
  $('progressFill').style.width = `${pct}%`;
  $('progressTrain').style.left = `${pct}%`;
  $('progressText').textContent =
    `${p.distance_from_origin_km} of ${p.total_distance_km} km · ${Math.round(pct)}%`;

  const leg = p.leg;
  let text;
  if (p.status === 'at_station') {
    text = `Standing at ${leg.from.name} (${leg.from.code}).`;
  } else {
    text = `Between ${leg.from.name} (${leg.from.code}) and ${leg.to.name} (${leg.to.code}), ` +
           `${Math.round(leg.fraction * 100)}% of the leg.`;
  }
  const delay = p.delay_minutes;
  text += delay === 0
    ? ' Running to schedule.'
    : delay > 0
      ? ` Running ${delay} min late, so every time below is ${delay} min after the timetable.`
      : ` Running ${-delay} min early.`;
  $('status').textContent = text;
}

/* ---------------------------------------------------------------- ticking */

function queryForTick() {
  const q = new URLSearchParams({ delay_minutes: String(state.delay) });
  if (state.freeze) q.set('at', $('clock').value);
  return q;
}

function renderLivePanel(p) {
  $('clockShown').textContent = p.clock;
  const chip = $('chip');
  chip.hidden = false;
  chip.className = 'chip live';
  $('chipText').textContent = 'LIVE \u00b7 THIS DEVICE';

  const n = p.next_station;
  $('nextName').textContent = n.name;
  $('nextCode').textContent = `${n.code} \u00b7 ${n.eta_minutes} min away \u00b7 ${n.distance_km} km from origin`;
  $('schedArr').textContent = n.scheduled || '-';
  $('schedDay').textContent = `day ${n.scheduled_day}`;
  $('expArr').textContent = n.expected || '-';
  $('expDay').textContent = n.expected
    ? `day ${n.expected_day} \u00b7 at the timetable's pace from here`
    : 'the timetable is not running this train now';
  $('remaining').textContent = `${p.remaining_distance_km} km`;
  $('covered').textContent = `${p.distance_from_origin_km} of ${p.total_distance_km} km done`;

  const pct = p.total_distance_km ? (p.distance_from_origin_km / p.total_distance_km) * 100 : 0;
  $('progressFill').style.width = `${pct}%`;
  $('progressTrain').style.left = `${pct}%`;
  $('progressText').textContent =
    `${p.distance_from_origin_km} of ${p.total_distance_km} km \u00b7 ${Math.round(pct)}%`;

  const leg = p.leg;
  const off = p.offset_km === 0 ? 'on the route line' : `${p.offset_km} km off the route line`;
  let text = `From this device: between ${leg.from.name} (${leg.from.code}) and ${leg.to.name} `
           + `(${leg.to.code}), ${Math.round(leg.fraction * 100)}% of the leg, ${off}. `;
  if (p.delay_minutes > 0) {
    text += `That is ${p.delay_minutes} min behind where the timetable puts the train at ${p.clock}.`;
  } else if (p.delay_minutes < 0) {
    text += `That is ${-p.delay_minutes} min ahead of where the timetable puts the train at ${p.clock}.`;
  } else if (p.delay_minutes === 0) {
    text += `That is where the timetable puts the train at ${p.clock}.`;
  } else {
    const origin = state.train.origin;
    text += `The timetable is not running this train at ${p.clock} (it next leaves `
          + `${origin.name} at ${state.train.stops[0].departure || state.train.stops[0].arrival}), `
          + 'so there is nothing to compare the position with.';
  }
  $('status').textContent = text;
}

async function tick() {
  if (!state.train) return;
  const a = assessLive();
  paintLive(a);

  if (a.status === 'live') {
    const p = livePosition(a.proj);
    state.position = p;
    renderLivePanel(p);
    moveTrain(p);
    drawProgress2d(p);
    if (state.view === '3d') update3d(p);
    renderRoute(state.train, p);
    return;          // live means live: no position request is made at all
  }

  try {
    const p = await api(`/trains/${state.train.number}/position?${queryForTick()}`);
    state.position = p;
    renderPanel(p);
    moveTrain(p);
    drawProgress2d(p);
    if (state.view === '3d') update3d(p);
    renderRoute(state.train, p);
  } catch (err) {
    $('status').textContent = `Position unavailable: ${err.message}`;
  }
}

function startTimer() {
  if (state.timer) clearInterval(state.timer);
  state.timer = setInterval(tick, 1000);
}

/* ---------------------------------------------------------------- views */

function setView(view) {
  state.view = view;
  $('view2d').classList.toggle('active', view === '2d');
  $('view3d').classList.toggle('active', view === '3d');
  $('map').hidden = view === '3d';
  $('map3d').hidden = view === '2d';
  $('follow2d').parentElement.style.visibility = view === '2d' ? 'visible' : 'hidden';
  $('viewHint').textContent = view === '3d'
    ? 'tilted map, camera on the train, heading along the timetable line'
    : '';
  if (view === '3d') {
    init3d();
    if (state.map3d) setTimeout(() => state.map3d.resize(), 30);
    if (state.position) update3d(state.position);
  } else if (state.map) {
    state.map.invalidateSize();
  }
}

/* ---------------------------------------------------------------- loading */

async function loadTrain(number) {
  try {
    const train = await api(`/trains/${encodeURIComponent(number)}`);
    state.train = train;
    $('empty').hidden = true;
    $('panel').hidden = false;
    $('trainHead').hidden = false;
    $('routeWrap').hidden = false;
    $('trainNumber').textContent = `TRAIN ${train.number}`;
    $('trainName').textContent = `${train.name} · ${train.origin.name} → ${train.destination.name}`;
    $('trainMeta').textContent =
      `${train.stop_count} stops · ${train.distance_km} km · ${train.duration} · ` +
      `spans ${train.day_count} day${train.day_count > 1 ? 's' : ''}`;
    document.title = `${train.number} ${train.name} · RailTrace`;
    drawRoute(train);
    renderRoute(train, null);
    await tick();
    startTimer();
    history.replaceState(null, '', `/ui/?train=${train.number}`);
  } catch (err) {
    // A failed lookup must not leave the empty-state line on screen next to the
    // error: hide it, and hide the route chrome that would otherwise show the
    // previous train's stops.
    $('empty').hidden = true;
    $('panel').hidden = false;
    $('routeWrap').hidden = true;
    $('trainHead').hidden = true;
    $('status').textContent = `No train ${number}: ${err.message}`;
  }
}

/* ---------------------------------------------------------------- search */

let searchTimer = null;

async function doSearch(q) {
  const box = $('results');
  if (!q.trim()) {
    box.hidden = true;
    return;
  }
  try {
    const res = await api(`/search?q=${encodeURIComponent(q)}&limit=8`);
    box.innerHTML = '';
    if (!res.count) {
      const d = document.createElement('div');
      d.className = 'none';
      d.textContent = res.message || 'no matches';
      box.appendChild(d);
    } else {
      res.results.forEach((r) => {
        const b = document.createElement('button');
        b.innerHTML = `<strong>${r.number}</strong> ${r.name} <span class="c">${r.origin.code} → ${r.destination.code}</span>`;
        b.addEventListener('click', () => {
          box.hidden = true;
          $('q').value = `${r.number} ${r.name}`;
          loadTrain(r.number);
        });
        box.appendChild(b);
      });
    }
    box.hidden = false;
  } catch (err) {
    box.innerHTML = `<div class="none">${err.message}</div>`;
    box.hidden = false;
  }
}

/* ---------------------------------------------------------------- wiring */

function istNowValue() {
  const now = new Date();
  const ist = new Date(now.getTime() + (330 + now.getTimezoneOffset()) * 60000);
  return `${String(ist.getHours()).padStart(2, '0')}:${String(ist.getMinutes()).padStart(2, '0')}`;
}

function wire() {
  $('q').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const value = e.target.value;
    searchTimer = setTimeout(() => doSearch(value), 200);
  });

  document.querySelectorAll('.quick button').forEach((b) => {
    b.addEventListener('click', () => loadTrain(b.dataset.train));
  });

  const delayInput = $('delay');
  const setDelay = (value) => {
    state.delay = Math.max(-30, Math.min(180, value));
    delayInput.value = state.delay;
    $('delayOut').textContent = `${state.delay > 0 ? '+' : ''}${state.delay} min`;
    tick();
  };
  delayInput.addEventListener('input', (e) => setDelay(Number(e.target.value)));
  $('delayUp').addEventListener('click', () => setDelay(state.delay + 15));
  $('delayDown').addEventListener('click', () => setDelay(state.delay - 15));
  $('delayReset').addEventListener('click', () => setDelay(0));

  $('freeze').addEventListener('change', () => {
    state.freeze = $('freeze').checked;
    tick();
  });
  $('clock').addEventListener('input', () => tick());
  $('clockNow').addEventListener('click', () => {
    $('clock').value = istNowValue();
    $('freeze').checked = true;
    state.freeze = true;
    tick();
  });

  $('view2d').addEventListener('click', () => setView('2d'));
  $('view3d').addEventListener('click', () => setView('3d'));

  $('follow').addEventListener('change', () => {
    if ($('follow').checked) startFollow(); else stopFollow();
  });
}

async function boot() {
  initMap();
  wire();
  try {
    const meta = await api('/meta');
    $('attribution').textContent =
      `${meta.attribution} Data snapshot: ${meta.data_date}, ${meta.file_sha256.slice(0, 12)}…`;
    // Keep the banner honest about which timetable is loaded, and show the licence.
    const lead = $('datasetLead');
    if (lead && meta.data_date) {
      lead.textContent =
        `This is the ${meta.resource_title || 'loaded timetable'} and a scheduled position, `
        + 'not live data.';
    }
    const dateSpan = $('datasetDate');
    if (dateSpan && meta.data_date) dateSpan.textContent = meta.resource_title || meta.data_date;
    const lic = $('licence');
    if (lic && meta.licence_name) {
      lic.textContent = `${meta.licence_name}. `;
      const a = document.createElement('a');
      a.href = meta.licence_url;
      a.textContent = meta.licence_url;
      a.rel = 'noopener';
      lic.appendChild(a);
    }
  } catch {
    $('attribution').textContent = ATTRIBUTION_FALLBACK;
  }

  const params = new URLSearchParams(window.location.search);
  if (params.get('delay')) {
    state.delay = Number(params.get('delay')) || 0;
    $('delay').value = state.delay;
    $('delayOut').textContent = `${state.delay > 0 ? '+' : ''}${state.delay} min`;
  }
  if (params.get('at')) {
    $('clock').value = params.get('at');
    $('freeze').checked = params.get('freeze') !== '0';
    state.freeze = $('freeze').checked;
  } else {
    $('clock').value = istNowValue();
  }
  if (params.get('view') === '3d') setView('3d');
  if (params.get('follow') === '1') {
    $('follow').checked = true;
    startFollow();
  }
  const train = params.get('train');
  if (train) loadTrain(train);
}

boot();
