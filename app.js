// CragCam: label the climbing routes in front of you using compass + GPS.
// GPS only knows which crag you're at; route positions come from the left-to-right
// route order plus a quick calibration ("this is route X") made where you stand.
'use strict';

const $ = (id) => document.getElementById(id);
const STORE = 'cragcam.v1';
const MOVE_WARN_M = 60; // warn if you walked this far from where you calibrated

const state = {
  area: null,
  routes: [],
  heading: null,        // smoothed compass heading, degrees 0-360
  simulated: false,     // true when no compass (desktop testing)
  pos: null,            // {lat, lng, acc}
  current: null,        // route under the crosshair
  settings: { fov: 50, spacing: 0.6 },
  anchors: [],          // [{lr, heading, lat, lng}] at most 2
  els: [],              // label elements, one per route
};

// ---------- helpers ----------
const norm = (d) => ((d % 360) + 360) % 360;
const diff = (a, b) => ((a - b + 540) % 360) - 180; // signed a-b in [-180,180)
function distM(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const mpUrl = (r) => 'https://www.mountainproject.com/search?q=' + encodeURIComponent(r.name + ' ' + state.area.name);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function save() {
  localStorage.setItem(STORE, JSON.stringify({ settings: state.settings, anchors: state.anchors }));
}
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) || '{}');
    Object.assign(state.settings, s.settings || {});
    state.anchors = s.anchors || [];
  } catch { /* ignore */ }
}

// ---------- calibration model ----------
// Compass bearing (from where you stand) of a route, given its left-to-right index.
function bearingOf(lr) {
  const a = state.anchors;
  if (a.length === 0) return null;
  if (a.length === 1) return norm(a[0].heading + (lr - a[0].lr) * state.settings.spacing);
  const [p, q] = a[0].lr < a[1].lr ? a : [a[1], a[0]];
  const perRoute = diff(q.heading, p.heading) / (q.lr - p.lr);
  return norm(p.heading + (lr - p.lr) * perRoute);
}

function addAnchor(route) {
  if (state.heading == null) return;
  const anchor = { lr: route.lr, heading: state.heading, lat: state.pos?.lat, lng: state.pos?.lng };
  const a = state.anchors.filter((x) => x.lr !== route.lr);
  if (a.length < 2) a.push(anchor);
  else {
    // replace the anchor closer to this route so the two stay spread apart
    const i = Math.abs(a[0].lr - route.lr) < Math.abs(a[1].lr - route.lr) ? 0 : 1;
    a[i] = anchor;
  }
  state.anchors = a;
  save();
}

// ---------- sensors ----------
let sx = 0, sy = 0; // smoothed heading vector
function feedHeading(h) {
  const r = (h * Math.PI) / 180, k = 0.2;
  if (state.heading == null) { sx = Math.cos(r); sy = Math.sin(r); }
  else { sx += (Math.cos(r) - sx) * k; sy += (Math.sin(r) - sy) * k; }
  state.heading = norm((Math.atan2(sy, sx) * 180) / Math.PI);
}

function onOrient(e) {
  let h = null;
  if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading; // iPhone
  else if (e.absolute && e.alpha != null) h = 360 - e.alpha;                    // Android
  if (h != null && !isNaN(h)) { state.simulated = false; feedHeading(h); }
}

async function startSensors() {
  // iPhone: must ask inside the tap handler
  if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) {
    try {
      const res = await DeviceOrientationEvent.requestPermission();
      if (res !== 'granted') banner('Compass access was denied. In Settings › Safari, allow Motion & Orientation Access, then reload.');
    } catch (err) { banner('Compass permission failed: ' + err.message); }
  }
  window.addEventListener('deviceorientationabsolute', onOrient, true);
  window.addEventListener('deviceorientation', onOrient, true);

  if ('geolocation' in navigator) {
    navigator.geolocation.watchPosition(
      (p) => { state.pos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }; },
      () => { $('gps').textContent = 'no GPS'; },
      { enableHighAccuracy: true, maximumAge: 5000 }
    );
  }

  // No compass after 1.5 s (desktop) → simulated heading you can turn with keys/drag
  setTimeout(() => {
    if (state.heading == null) { state.simulated = true; state.heading = 90; sx = 0; sy = 1; }
  }, 1500);
}

async function startCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } }, audio: false,
    });
    $('cam').srcObject = stream;
  } catch (err) {
    banner('Camera unavailable (' + err.name + '). Labels still work without it.');
  }
}

// ---------- labels ----------
function buildLabels() {
  const box = $('labels');
  state.els = state.routes.map((r) => {
    const el = document.createElement('div');
    el.className = 'lbl';
    el.innerHTML = esc(r.name) + '<b>' + esc(r.grade || '') + '</b>';
    el.hidden = true;
    box.appendChild(el);
    return el;
  });
}

function frame() {
  requestAnimationFrame(frame);
  const h = state.heading;
  $('hdg').textContent = h == null ? '---°' : Math.round(h) + '°' + (state.simulated ? ' (sim)' : '');
  updateGps();
  if (h == null) return;

  const W = innerWidth, H = innerHeight;
  const pxPerDeg = W / state.settings.fov;
  const cy = H * 0.45;
  const rows = [cy - 85, cy - 130, cy - 175, cy - 220]; // label rows above the crosshair

  // routes in view, nearest the crosshair first
  const inView = [];
  state.routes.forEach((r, i) => {
    state.els[i].hidden = true;
    const b = bearingOf(r.lr);
    if (b == null) return;
    const off = diff(b, h);
    if (Math.abs(off) <= state.settings.fov / 2 + 4) inView.push({ r, i, off });
  });
  inView.sort((a, b) => Math.abs(a.off) - Math.abs(b.off));

  // only treat as "under the crosshair" if within ~ one route's width
  const tol = Math.max(1.5, Math.abs(perRouteDeg()) * 0.75);
  const best = inView[0] && Math.abs(inView[0].off) <= tol ? inView[0].r : null;
  if (best !== state.current) setCurrent(best);

  // place labels greedily: nearest first, skip any that would overlap others in every row
  const taken = rows.map(() => []);
  for (const { r, i, off } of inView) {
    const el = state.els[i];
    const w = (el._w ||= measure(el)) + 8;
    const x = W / 2 + off * pxPerDeg;
    const lo = x - w / 2, hi = x + w / 2;
    if (r === best) { place(el, x, cy - 40); continue; }
    const row = taken.findIndex((spans) => spans.every(([a, b]) => hi < a || lo > b));
    if (row < 0) continue;
    taken[row].push([lo, hi]);
    place(el, x, rows[row]);
  }
}
function place(el, x, y) {
  el.hidden = false;
  el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`;
}
function measure(el) {
  el.hidden = false;
  const w = el.offsetWidth;
  el.hidden = true;
  return w;
}

function perRouteDeg() {
  const a = state.anchors;
  if (a.length === 2) return diff(a[1].heading, a[0].heading) / (a[1].lr - a[0].lr);
  return state.settings.spacing;
}

function setCurrent(r) {
  if (state.current) state.els[state.routes.indexOf(state.current)].classList.remove('on');
  state.current = r;
  const cal = state.anchors.length;
  if (r) {
    state.els[state.routes.indexOf(r)].classList.add('on');
    $('rName').textContent = r.name;
    $('rMeta').textContent = [r.grade, r.type, '#' + (r.lr + 1) + ' from left',
      cal === 1 ? 'rough (1 anchor)' : ''].filter(Boolean).join(' · ');
    $('mpBtn').href = mpUrl(r);
    $('mpBtn').hidden = false;
    $('snapBtn').hidden = false;
    $('fixBtn').textContent = 'Wrong route?';
  } else {
    $('rName').textContent = cal ? 'Aim at a route' : 'Calibrate to begin';
    $('rMeta').textContent = cal
      ? (cal === 1 ? 'Tip: tap “This is…” on a second route far away for accuracy.' : 'No route under the crosshair.')
      : 'Aim the crosshair at a route you know, then tap “This is…”';
    $('mpBtn').hidden = true;
    $('snapBtn').hidden = true;
    $('fixBtn').textContent = 'This is…';
  }
}

let gpsTick = 0;
function updateGps() {
  if (++gpsTick % 30) return;
  const p = state.pos;
  if (!p) return;
  const d = distM(p, state.area);
  $('gps').textContent = d < 1000 ? Math.round(d) + ' m from ' + state.area.name : (d / 1000).toFixed(1) + ' km away';
  const a = state.anchors[0];
  if (a && a.lat != null && distM(p, a) > MOVE_WARN_M) banner('You’ve moved since calibrating. Re-aim at a known route and tap “This is…”.', true);
  else if (bannerSticky) banner(null);
}

let bannerSticky = false;
function banner(msg, sticky) {
  bannerSticky = !!(msg && sticky);
  $('banner').hidden = !msg;
  if (msg) $('banner').textContent = msg;
}

// ---------- route picker ----------
function openPicker() {
  $('picker').hidden = false;
  $('search').value = '';
  renderList('');
  // scroll near the current guess
  const near = $('routeList').querySelector('.near');
  if (near) near.scrollIntoView({ block: 'center' });
}
function renderList(q) {
  q = q.trim().toLowerCase();
  const near = state.current ? state.current.lr : -99;
  $('routeList').innerHTML = state.routes
    .filter((r) => !q || r.name.toLowerCase().includes(q) || (r.grade || '').toLowerCase().includes(q))
    .map((r) => `<li data-lr="${r.lr}" class="${Math.abs(r.lr - near) <= 2 ? 'near' : ''}"><span class="n">${r.lr + 1}</span><span>${esc(r.name)}</span><span class="g">${esc(r.grade || '')}</span></li>`)
    .join('');
}

// ---------- photos (stored on the phone, for building an image library later) ----------
function db() {
  return new Promise((res, rej) => {
    const q = indexedDB.open('cragcam', 1);
    q.onupgradeneeded = () => q.result.createObjectStore('photos', { autoIncrement: true });
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}
async function savePhoto() {
  const v = $('cam'), r = state.current;
  if (!r || !v.videoWidth) { banner('No camera image to save.'); setTimeout(() => banner(null), 2500); return; }
  const c = $('grab');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.85));
  const d = await db();
  d.transaction('photos', 'readwrite').objectStore('photos').add({
    routeId: r.id, route: r.name, grade: r.grade, area: state.area.name,
    heading: state.heading, lat: state.pos?.lat, lng: state.pos?.lng, time: new Date().toISOString(), blob,
  });
  banner('Saved photo of ' + r.name);
  setTimeout(() => banner(null), 2000);
}
async function allPhotos() {
  const d = await db();
  return new Promise((ok) => {
    const q = d.transaction('photos').objectStore('photos').getAll();
    q.onsuccess = () => ok(q.result);
  });
}
async function exportPhotos() {
  const list = await allPhotos();
  if (!list.length) return alert('No saved photos yet.');
  for (const p of list) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(p.blob);
    a.download = `${p.area}_${p.route}_${p.time.slice(0, 19)}.jpg`.replace(/[^\w.-]+/g, '_');
    a.click();
  }
}

// ---------- settings ----------
async function openSettings() {
  const s = state.settings;
  $('fov').value = s.fov; $('fovVal').textContent = s.fov;
  $('spacing').value = s.spacing; $('spVal').textContent = s.spacing;
  const a = state.anchors;
  $('calInfo').textContent = a.length
    ? 'Calibrated on: ' + a.map((x) => state.routes.find((r) => r.lr === x.lr)?.name).join(' and ')
    : 'Not calibrated yet.';
  $('photoInfo').textContent = 'Photos saved on this phone: ' + (await allPhotos()).length;
  $('settings').hidden = false;
}

// ---------- wiring ----------
function wire() {
  $('startBtn').onclick = async () => {
    $('start').hidden = true;
    $('live').hidden = false;
    await startSensors();
    startCamera();
    setCurrent(null);
    requestAnimationFrame(frame);
  };
  $('fixBtn').onclick = openPicker;
  $('pickClose').onclick = () => ($('picker').hidden = true);
  $('search').oninput = (e) => renderList(e.target.value);
  $('routeList').onclick = (e) => {
    const li = e.target.closest('li');
    if (!li) return;
    addAnchor(state.routes.find((r) => r.lr === +li.dataset.lr));
    $('picker').hidden = true;
    banner(null);
  };
  $('snapBtn').onclick = savePhoto;
  $('menuBtn').onclick = openSettings;
  $('setClose').onclick = () => ($('settings').hidden = true);
  $('fov').oninput = (e) => { state.settings.fov = +e.target.value; $('fovVal').textContent = e.target.value; save(); };
  $('spacing').oninput = (e) => { state.settings.spacing = +e.target.value; $('spVal').textContent = e.target.value; save(); };
  $('resetCal').onclick = () => { state.anchors = []; save(); setCurrent(null); openSettings(); };
  $('exportPhotos').onclick = exportPhotos;

  // desktop simulation: arrow keys / drag to turn
  addEventListener('keydown', (e) => {
    if (!state.simulated || !$('picker').hidden) return;
    const step = e.shiftKey ? 5 : 0.5;
    if (e.key === 'ArrowLeft') setSim(state.heading - step);
    if (e.key === 'ArrowRight') setSim(state.heading + step);
  });
  let dragX = null;
  addEventListener('pointerdown', (e) => { if (state.simulated && (e.target === $('cam') || e.target === document.body)) dragX = e.clientX; });
  addEventListener('pointermove', (e) => {
    if (dragX == null) return;
    setSim(state.heading - (e.clientX - dragX) / (innerWidth / state.settings.fov));
    dragX = e.clientX;
  });
  addEventListener('pointerup', () => (dragX = null));
}
function setSim(h) {
  state.heading = norm(h);
  const r = (state.heading * Math.PI) / 180;
  sx = Math.cos(r); sy = Math.sin(r);
}

async function init() {
  load();
  wire();
  const data = await fetch('data/cactus-cliff.json').then((r) => r.json());
  state.area = { name: data.area, lat: data.lat, lng: data.lng };
  state.routes = data.routes;
  buildLabels();
  $('areaName').textContent = data.path + ' · ' + data.routes.length + ' routes';
  $('startBtn').disabled = false;
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
}
init().catch((e) => { $('areaName').textContent = 'Failed to load: ' + e.message; });
