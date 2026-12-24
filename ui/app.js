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
  state.trainMarker.bindPopup(
    `${state.train.number} ${state.train.name}<br>` +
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

async function tick() {
  if (!state.train) return;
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
    $('panel').hidden = false;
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
}

async function boot() {
  initMap();
  wire();
  try {
    const meta = await api('/meta');
    $('attribution').textContent =
      `${meta.attribution} Data snapshot: ${meta.data_date}, ${meta.file_sha256.slice(0, 12)}…`;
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
  const train = params.get('train');
  if (train) loadTrain(train);
}

boot();
