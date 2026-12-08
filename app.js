// CragCam: which climbing route am I looking at?
//
// Two ways to answer, most accurate first:
//  1. Topo match: a saved photo of this wall with route lines drawn on it is found in
//     the live camera image (feature matching), and the lines are drawn on the rock.
//  2. Sensors: gyroscope direction + routes you've tagged. Good for "roughly where",
//     and it only names one route when its uncertainty allows.
// When the two disagree, or neither is sure, the app says so instead of guessing.

import { sense, startSensors, setSimulated, diff } from './js/sense.js';
import { Calibration, judge, distM } from './js/calib.js';
import { listTopos, deleteTopo, exportTopo, importTopo, TopoEditor, drawLine } from './js/topo.js';
import { Matcher } from './js/match.js';

const $ = (id) => document.getElementById(id);
const STORE = 'cragcam.v2';
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const app = {
  area: null,
  routes: [],
  byLr: new Map(),
  pos: null,
  settings: { fov: 50 },
  calib: new Calibration(),
  topos: [],
  matcher: new Matcher(),
  lastMatch: null,  // last accepted worker result
  hist: [],         // ids (or null) of the last few match results
  verdict: null,
  els: [],
};
window.cragcam = app; // handy for debugging in the console

// ---------- persistence ----------
function save() {
  localStorage.setItem(STORE, JSON.stringify({ settings: app.settings, calib: app.calib.toJSON() }));
}
function loadSaved() {
  try { return JSON.parse(localStorage.getItem(STORE) || '{}'); } catch { return {}; }
}

// ---------- camera ----------
async function startCamera() {
  try {
    $('cam').srcObject = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false,
    });
  } catch (err) {
    banner('Camera unavailable (' + err.name + '). Sensor mode still works; topo matching needs the camera.');
  }
}

// video pixel → screen pixel (the video is shown with object-fit: cover)
function videoToScreen(x, y) {
  const v = $('cam'), W = innerWidth, H = innerHeight;
  const s = Math.max(W / v.videoWidth, H / v.videoHeight);
  return [x * s + (W - v.videoWidth * s) / 2, y * s + (H - v.videoHeight * s) / 2];
}
const crosshair = () => [innerWidth / 2, innerHeight * 0.45];
const pxPerDeg = () => innerWidth / app.settings.fov;

// ---------- topo matching ----------
const ACCEPT_INLIERS = 25, ACCEPT_RATIO = 0.3, MAX_AGE_MS = 800;

function candidateTopos() {
  const near = app.topos.filter((t) => !app.pos || t.lat == null || distM(app.pos, t) < 500);
  const locked = lockedId();
  const ids = near.map((t) => t.id);
  if (locked) return [locked];
  // rotate through nearby topos a few at a time
  app.rot = ((app.rot || 0) + 1) % Math.max(1, ids.length);
  return ids.length <= 3 ? ids : [...ids.slice(app.rot), ...ids.slice(0, app.rot)].slice(0, 3);
}

function lockedId() {
  const h = app.hist.slice(-3);
  const counts = {};
  h.forEach((id) => id && (counts[id] = (counts[id] || 0) + 1));
  const id = Object.keys(counts).find((k) => counts[k] >= 2);
  return id || null;
}

app.matcher.onResult = (r) => {
  const ok = r.H && r.inliers >= ACCEPT_INLIERS && r.inliers / r.good >= ACCEPT_RATIO;
  app.hist.push(ok ? r.id : null);
  if (app.hist.length > 6) app.hist.shift();
  if (ok) app.lastMatch = r;
  app.matchDebug = r;
};
app.matcher.onState = () => updateMatchInfo();

function topoVerdict() {
  const m = app.lastMatch, id = lockedId();
  if (!m || !id || m.id !== id) return null;
  const topo = app.topos.find((t) => t.id === id);
  if (!topo) return null;
  const age = performance.now() - m.t;
  const turned = m.az != null && sense.az != null ? diff(sense.az, m.az) : 0;
  const shiftX = -turned * pxPerDeg(); // compensate small turns since the frame was grabbed

  const map = ([nx, ny]) => {
    const x = nx * m.tw, y = ny * m.th, H = m.H;
    const w = H[6] * x + H[7] * y + H[8];
    const fx = (H[0] * x + H[1] * y + H[2]) / w, fy = (H[3] * x + H[4] * y + H[5]) / w;
    const [sx, sy] = videoToScreen(fx / m.frameScale, fy / m.frameScale);
    return [sx + shiftX, sy];
  };
  const lines = topo.routes.map((r) => ({ r, pts: r.pts.map(map) }));
  const quad = [[0, 0], [1, 0], [1, 1], [0, 1]].map(map);
  const [cx, cy] = crosshair();
  const ranked = lines.map((l) => ({ ...l, d: distToLine(cx, cy, l.pts) })).sort((a, b) => a.d - b.d);

  const notes = [];
  let level = 'matched';
  if (age > MAX_AGE_MS || Math.abs(turned) > 1 || sense.jitter > 1) { level = 'uncertain'; notes.push('Hold steady for a moment.'); }
  if (!inside(cx, cy, quad)) { level = 'uncertain'; notes.push('Crosshair is outside the topo photo’s area.'); }
  const [a, b] = ranked;
  if (!a || a.d > 80 || (b && a.d > 0.5 * b.d)) {
    level = 'uncertain';
    notes.push(b && a.d <= 80 ? 'Crosshair is between two lines: aim right at one.' : 'Aim the crosshair directly at a drawn line.');
  }
  if (topo.routes.length < 2 && level === 'matched') {
    level = 'likely';
    notes.push('This topo has only one line drawn, so a neighbouring route can’t be ruled out.');
  }
  const route = app.byLr.get(a?.r.lr) || null;
  return {
    kind: 'topo', level, route, topo, lines, notes,
    candidates: level === 'uncertain' && a ? [a, b].filter(Boolean).filter((x) => x.d < 120).map((x) => app.byLr.get(x.r.lr)) : [],
    meta: `${m.inliers} matching points`,
  };
}

function distToLine(px, py, pts) {
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L));
    best = Math.min(best, Math.hypot(px - ax - t * dx, py - ay - t * dy));
  }
  return pts.length === 1 ? Math.hypot(px - pts[0][0], py - pts[0][1]) : best;
}
function inside(x, y, q) {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = q[i], [bx, by] = q[(i + 1) % 4];
    const c = Math.sign((bx - ax) * (y - ay) - (by - ay) * (x - ax));
    if (c && s && c !== s) return false;
    s = c || s;
  }
  return true;
}

// ---------- sensor mode ----------
function sensorVerdict() {
  if (sense.az == null || !app.calib.anchors.length) return null;
  const extra = [];
  if (sense.steep) extra.push('steep');
  if (sense.jitter > 1.5) extra.push('shaky');
  const j = judge(app.calib.locate(sense.az, sense.jitter, app.pos), app.routes, extra);
  if (!j) return null;
  const notes = j.flags.map((f) => FLAG_TEXT[f]).filter(Boolean);
  if (j.offWall) return { kind: 'sensor', level: 'uncertain', route: null, candidates: [], notes: ['Not pointing at the routes you calibrated.', ...notes] };
  return { kind: 'sensor', level: j.level, route: j.route, candidates: j.candidates, notes, meta: `±${(2 * j.sigma).toFixed(1)} routes` };
}
const FLAG_TEXT = {
  restored: 'Calibration restored after a restart: tag one route you know to line it up.',
  moved: 'You’ve moved more than 40 m since calibrating: tag routes again from here.',
  'one-anchor': 'Only one route tagged: tag another well to the left or right.',
  extrapolated: 'Beyond your tagged routes: tag a route on this side for accuracy.',
  stale: 'Calibrated over 15 minutes ago: re-tag a route to correct drift.',
  steep: 'Hold the phone more upright.',
  shaky: 'Hold steady.',
};

// ---------- the main loop ----------
function frame() {
  requestAnimationFrame(frame);
  $('hdg').textContent = sense.az == null ? '---°' : Math.round(sense.az) + '°' + (sense.simulated ? ' (sim)' : '');
  updateGps();
  if (sense.az == null) return;

  if (app.topos.length) app.matcher.tick($('cam'), candidateTopos(), sense.az);

  const tv = topoVerdict();
  const sv = sensorVerdict();
  let v = tv || sv || { kind: 'none', level: 'none' };

  // cross-check: a confident sensor answer that contradicts the photo match is a red flag
  if (tv && sv && tv.route && sv.level === 'likely' && sv.route && sv.route.lr !== tv.route.lr && tv.level !== 'uncertain') {
    v = { ...tv, level: 'uncertain', candidates: [tv.route, sv.route], notes: ['Photo match and sensors disagree. Check very carefully, or re-tag.', ...tv.notes] };
  }
  app.verdict = v;
  drawOverlay(tv);
  drawLabels(!tv);
  renderCard(v);
}

function drawOverlay(tv) {
  const c = $('overlay'), dpr = devicePixelRatio || 1;
  if (c.width !== innerWidth * dpr || c.height !== innerHeight * dpr) { c.width = innerWidth * dpr; c.height = innerHeight * dpr; }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, innerWidth, innerHeight);
  if (!tv) return;
  const hot = tv.level !== 'uncertain' ? tv.route : null;
  for (const l of tv.lines) drawLine(g, l.pts, l.r.name + ' ' + (app.byLr.get(l.r.lr)?.grade || ''), hot && l.r.lr === hot.lr, hot && l.r.lr !== hot.lr ? 0.7 : 1);
}

function buildLabels() {
  const box = $('labels');
  app.els = app.routes.map((r) => {
    const el = document.createElement('div');
    el.className = 'lbl';
    el.innerHTML = esc(r.name) + '<b>' + esc(r.grade || '') + '</b>';
    el.hidden = true;
    box.appendChild(el);
    return el;
  });
}

function drawLabels(show) {
  const v = app.verdict, W = innerWidth, cy = crosshair()[1];
  const rows = [cy - 85, cy - 130, cy - 175, cy - 220];
  app.els.forEach((el) => (el.hidden = true));
  if (!show || !app.calib.anchors.length) return;
  const inView = [];
  app.routes.forEach((r, i) => {
    const off = diff(app.calib.bearingOf(r.lr), sense.az);
    if (Math.abs(off) <= app.settings.fov / 2 + 4) inView.push({ r, i, off });
  });
  inView.sort((a, b) => Math.abs(a.off) - Math.abs(b.off));
  const taken = rows.map(() => []);
  const sure = v && v.level === 'likely' ? v.route : null;
  const cands = new Set((v?.candidates || []).map((r) => r.lr));
  for (const { r, i, off } of inView) {
    const el = app.els[i];
    el.classList.toggle('on', !!sure && r.lr === sure.lr);
    el.classList.toggle('dim', app.calib.anchors.length < 2 || !app.calib.verified);
    const w = (el._w ||= measure(el)) + 8, x = W / 2 + off * pxPerDeg();
    if (sure && r.lr === sure.lr) { place(el, x, cy - 40); continue; }
    const row = taken.findIndex((sp) => sp.every(([a, b]) => x + w / 2 < a || x - w / 2 > b));
    if (row < 0 && !cands.has(r.lr)) continue;
    const rr = row < 0 ? 0 : row;
    taken[rr].push([x - w / 2, x + w / 2]);
    place(el, x, rows[rr]);
  }
}
function place(el, x, y) { el.hidden = false; el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`; }
function measure(el) { el.hidden = false; const w = el.offsetWidth; el.hidden = true; return w; }

let lastCard = '';
function renderCard(v) {
  const pill = { matched: 'MATCHED TO TOPO PHOTO', likely: v.kind === 'topo' ? 'LIKELY · TOPO PHOTO' : 'LIKELY · SENSORS ONLY', uncertain: 'NOT SURE', none: 'NOT CALIBRATED' }[v.level];
  let name, meta = '';
  if (v.level === 'none') {
    name = 'Tag a route to begin';
    meta = 'Aim the crosshair at a route you know for certain, then tap “Tag route”. Or use a topo photo (settings).';
  } else if (v.level === 'uncertain') {
    const c = v.candidates || [];
    name = c.length === 0 ? 'No route identified' : c.length <= 3 ? c.map((r) => r.name).join(' or ') : `One of ${c.length} routes: ${c[0].name} … ${c[c.length - 1].name}`;
    meta = c.length ? c.map((r) => `${r.name} ${r.grade || ''}`).slice(0, 4).join(' · ') : '';
  } else {
    const r = v.route;
    name = r.name;
    meta = [r.grade, r.type, '#' + (r.lr + 1) + ' from left', v.meta].filter(Boolean).join(' · ');
  }
  const single = v.level === 'matched' || v.level === 'likely' ? v.route : null;
  const key = [v.level, name, meta, (v.notes || []).join('|'), single?.lr].join('§');
  if (key === lastCard) return;
  lastCard = key;
  $('pill').className = 'pill ' + v.level;
  $('pill').textContent = pill;
  $('rName').textContent = name;
  $('rName').classList.toggle('multi', v.level === 'uncertain');
  $('rMeta').textContent = meta;
  $('notes').innerHTML = (v.notes || []).map((n) => `<li>${esc(n)}</li>`).join('');
  $('mpBtn').hidden = !single;
  if (single) $('mpBtn').href = 'https://www.mountainproject.com/search?q=' + encodeURIComponent(single.name + ' ' + app.area.name);
}

let gpsTick = 0;
function updateGps() {
  if (++gpsTick % 30 || !app.pos) return;
  const d = distM(app.pos, app.area);
  $('gps').textContent = (d < 1000 ? Math.round(d) + ' m' : (d / 1000).toFixed(1) + ' km') + ' from ' + app.area.name + ` (±${Math.round(app.pos.acc)} m)`;
}

let bannerTimer;
function banner(msg, ms) {
  clearTimeout(bannerTimer);
  $('banner').hidden = !msg;
  if (msg) $('banner').textContent = msg;
  if (msg && ms) bannerTimer = setTimeout(() => banner(null), ms);
}

// ---------- route picker ----------
let pickCb = null;
function openPicker(title, nearLr, cb) {
  pickCb = cb;
  $('pickTitle').textContent = title;
  $('picker').hidden = false;
  $('search').value = '';
  renderList('', nearLr);
  const near = $('routeList').querySelector('.near');
  if (near) near.scrollIntoView({ block: 'center' });
}
function renderList(q, nearLr = -99) {
  q = q.trim().toLowerCase();
  $('routeList').innerHTML = app.routes
    .filter((r) => !q || r.name.toLowerCase().includes(q) || (r.grade || '').toLowerCase().includes(q))
    .map((r) => `<li data-lr="${r.lr}" class="${Math.abs(r.lr - nearLr) <= 2 ? 'near' : ''}"><span class="n">${r.lr + 1}</span><span>${esc(r.name)}</span><span class="g">${esc(r.grade || '')}</span></li>`)
    .join('');
}

function tagRoute() {
  if (sense.az == null) return;
  const az = sense.az, jitter = sense.jitter; // freeze the direction at the moment of tapping
  if (jitter > 1.5) return banner('Hold the phone steady on the route, then tap “Tag route”.', 3000);
  const near = app.verdict?.route?.lr ?? app.verdict?.candidates?.[0]?.lr;
  openPicker('Which route is exactly under the crosshair? Only tag a route you are certain of.', near, (route) => {
    const res = app.calib.addAnchor(route, az, app.pos, sense.compassOffset);
    banner(res.msg, res.ok ? 4000 : 12000);
    save();
  });
}

// ---------- topos ----------
let editor;
// Any image source → upright JPEG, at most 1600 px on the long side.
async function normalise(src, w, h) {
  const s = Math.min(1, 1600 / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * s); c.height = Math.round(h * s);
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, 0, 0, c.width, c.height);
  return new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.9));
}

async function topoFromCamera() {
  $('topoSrc').hidden = true;
  const v = $('cam');
  if (!v.videoWidth) return banner('The camera isn’t available. Choose a photo instead.', 4000);
  openEditor(await normalise(v, v.videoWidth, v.videoHeight));
}

async function topoFromFile(file) {
  $('topoSrc').hidden = true;
  if (!file) return;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); // honour phone rotation
    if (Math.min(bmp.width, bmp.height) < 480) banner('That photo is quite small; matching works better with a full-size photo.', 5000);
    openEditor(await normalise(bmp, bmp.width, bmp.height));
  } catch (err) {
    banner('Could not open that image: ' + err.message, 5000);
  }
}

function openEditor(blob) {
  // Tag the topo with the crag's position. Use GPS only when you're actually at the crag,
  // so a photo imported at home still gets matched at the cliff.
  const here = app.pos && distM(app.pos, app.area) < 1000;
  const loc = here ? app.pos : app.area;
  editor.open(blob, { area: app.area.name, lat: loc.lat, lng: loc.lng, suggestLr: app.verdict?.route?.lr }, async (t) => {
    app.topos.push(t);
    app.matcher.start();
    await app.matcher.addTopo(t);
    banner(`Topo saved with ${t.routes.length} route line${t.routes.length > 1 ? 's' : ''}. Point at the wall to see it matched.`, 5000);
  });
}

async function loadTopos() {
  app.topos = (await listTopos()).filter((t) => t.area === app.area.name);
  if (app.topos.length) {
    app.matcher.start();
    for (const t of app.topos) await app.matcher.addTopo(t);
  }
}

function updateMatchInfo() {
  const m = app.matcher;
  const s = { off: app.topos.length ? '' : 'No topos yet.', loading: 'Loading image matcher (≈10 MB, first time only)…', ready: 'Image matcher ready.', failed: 'Image matcher failed to load: ' + (m.error || '') }[m.state];
  $('matchInfo').textContent = s;
  $('mstat').textContent = m.state === 'loading' ? 'loading matcher…' : m.state === 'failed' ? 'matcher failed' : '';
  $('topoList').innerHTML = app.topos.map((t) => {
    const f = m.topoInfo.get(t.id)?.features;
    const weak = f != null && f < 300 ? ' · ⚠ low detail, may not match well' : '';
    return `<li data-id="${t.id}"><span>${esc(t.name)}<br><small class="muted">${t.routes.length} lines · ${t.source === 'bundled' ? 'built-in' : 'on this phone'}${f != null ? ' · ' + f + ' features' : ''}${weak}</small></span>` +
      `<button data-act="export" class="btn">Share</button>${t.source === 'bundled' ? '' : '<button data-act="delete" class="btn">Delete</button>'}</li>`;
  }).join('');
}

// ---------- settings ----------
function openSettings() {
  $('fov').value = app.settings.fov; $('fovVal').textContent = app.settings.fov;
  const a = app.calib.anchors;
  $('calInfo').textContent = a.length
    ? `Tagged: ${a.map((x) => app.byLr.get(x.lr)?.name).join(', ')}${app.calib.verified ? '' : ' (restored, not yet re-checked)'}`
    : 'No routes tagged yet.';
  updateMatchInfo();
  $('settings').hidden = false;
}

// ---------- wiring ----------
function wire() {
  $('startBtn').onclick = async () => {
    $('start').hidden = true;
    $('live').hidden = false;
    await startSensors((m) => banner(m));
    startCamera();
    navigator.geolocation?.watchPosition(
      (p) => (app.pos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }),
      () => ($('gps').textContent = 'no GPS'),
      { enableHighAccuracy: true, maximumAge: 5000 });
    // restore last calibration once the compass has settled
    setTimeout(() => { app.calib.restore(loadSaved().calib, sense.compassOffset); }, 1200);
    requestAnimationFrame(frame);
  };
  $('tagBtn').onclick = tagRoute;
  $('topoBtn').onclick = () => ($('topoSrc').hidden = false);
  $('srcClose').onclick = () => ($('topoSrc').hidden = true);
  $('srcLive').onclick = topoFromCamera;
  $('srcFile').onchange = (e) => { topoFromFile(e.target.files[0]); e.target.value = ''; };
  $('pickClose').onclick = () => ($('picker').hidden = true);
  $('search').oninput = (e) => renderList(e.target.value);
  $('routeList').onclick = (e) => {
    const li = e.target.closest('li');
    if (!li) return;
    $('picker').hidden = true;
    pickCb?.(app.byLr.get(+li.dataset.lr));
  };
  $('menuBtn').onclick = openSettings;
  $('setClose').onclick = () => ($('settings').hidden = true);
  $('fov').oninput = (e) => { app.settings.fov = +e.target.value; $('fovVal').textContent = e.target.value; save(); };
  $('resetCal').onclick = () => { app.calib.reset(); save(); openSettings(); };
  $('topoList').onclick = async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const t = app.topos.find((x) => x.id === b.closest('li').dataset.id);
    if (b.dataset.act === 'export') exportTopo(t);
    if (b.dataset.act === 'delete' && confirm(`Delete topo “${t.name}” from this phone?`)) {
      await deleteTopo(t.id);
      app.topos = app.topos.filter((x) => x !== t);
      app.matcher.removeTopo(t.id);
      updateMatchInfo();
    }
  };
  $('importTopo').onchange = async (e) => {
    try {
      const t = await importTopo(e.target.files[0]);
      if (t.area !== app.area.name) banner(`That topo is for ${t.area}, not ${app.area.name}.`, 5000);
      else { app.topos.push(t); app.matcher.start(); await app.matcher.addTopo(t); updateMatchInfo(); }
    } catch (err) { banner('Could not import: ' + err.message, 5000); }
    e.target.value = '';
  };
  editor = new TopoEditor($('editor'), (near, cb) => openPicker('Which route are you drawing?', near, cb));

  // desktop: arrow keys / drag to turn
  addEventListener('keydown', (e) => {
    if (!sense.simulated || !$('picker').hidden) return;
    const step = e.shiftKey ? 5 : 0.5;
    if (e.key === 'ArrowLeft') setSimulated(sense.az - step);
    if (e.key === 'ArrowRight') setSimulated(sense.az + step);
  });
  let dragX = null;
  addEventListener('pointerdown', (e) => { if (sense.simulated && (e.target === $('cam') || e.target === document.body)) dragX = e.clientX; });
  addEventListener('pointermove', (e) => { if (dragX != null) { setSimulated(sense.az - (e.clientX - dragX) / pxPerDeg()); dragX = e.clientX; } });
  addEventListener('pointerup', () => (dragX = null));
}

async function init() {
  Object.assign(app.settings, loadSaved().settings || {});
  wire();
  const data = await fetch('data/cactus-cliff.json').then((r) => r.json());
  app.area = { name: data.area, lat: data.lat, lng: data.lng };
  app.routes = data.routes;
  app.byLr = new Map(app.routes.map((r) => [r.lr, r]));
  buildLabels();
  $('areaName').textContent = data.path + ' · ' + data.routes.length + ' routes';
  await loadTopos();
  $('startBtn').disabled = false;
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
}
init().catch((e) => { $('areaName').textContent = 'Failed to load: ' + e.message; });
