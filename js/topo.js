// Topos: a photo of a wall section with route lines drawn on it.
// Stored on the phone (IndexedDB), shareable as a .json file, and bundled ones
// ship with the app in data/topos/.

function db() {
  return new Promise((res, rej) => {
    const q = indexedDB.open('cragcam', 2);
    q.onupgradeneeded = () => {
      const d = q.result;
      if (!d.objectStoreNames.contains('topos')) d.createObjectStore('topos', { keyPath: 'id' });
    };
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((ok, bad) => {
    const t = d.transaction('topos', mode);
    const r = fn(t.objectStore('topos'));
    t.oncomplete = () => ok(r && r.result);
    t.onerror = () => bad(t.error);
  });
}

export const saveTopo = (t) => tx('readwrite', (s) => s.put(t));
export const deleteTopo = (id) => tx('readwrite', (s) => s.delete(id));
const localTopos = () => tx('readonly', (s) => s.getAll());

const toDataURL = (blob) => new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); });
const fromDataURL = (u) => fetch(u).then((r) => r.blob());

export async function listTopos() {
  const local = (await localTopos()).map((t) => ({ ...t, source: 'local' }));
  let bundled = [];
  try {
    const idx = await fetch('data/topos/index.json').then((r) => r.json());
    bundled = await Promise.all(idx.map(async (f) => fromFile(await fetch('data/topos/' + f).then((r) => r.json()), 'bundled')));
  } catch { /* none bundled */ }
  const ids = new Set(local.map((t) => t.id));
  return [...local, ...bundled.filter((t) => !ids.has(t.id))];
}

async function fromFile(j, source) {
  if (j.format !== 'cragcam-topo-1') throw new Error('Not a CragCam topo file');
  const { image, ...rest } = j;
  return { ...rest, blob: await fromDataURL(image), source };
}

export async function exportTopo(t) {
  const { blob, source, ...rest } = t;
  const json = JSON.stringify({ format: 'cragcam-topo-1', ...rest, image: await toDataURL(blob) });
  const file = new File([json], `topo_${t.area}_${t.name}.json`.replace(/[^\w.-]+/g, '_'), { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'CragCam topo' }); return; } catch { /* fall back */ }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
}

export async function importTopo(file) {
  const t = await fromFile(JSON.parse(await file.text()), 'local');
  await saveTopo({ ...t, source: undefined });
  return t;
}

// ---------- editor ----------
// Shows the captured photo; you pick a route, then tap along its line (bottom → top).
export class TopoEditor {
  constructor(el, pickRoute) {
    this.el = el;
    this.canvas = el.querySelector('canvas');
    this.pickRoute = pickRoute; // (nearLr, cb) => void
    this.initGestures();
    el.querySelector('[data-act=fit]').onclick = () => { this.view = { z: 1, x: 0, y: 0 }; this.draw(); };
    el.querySelector('[data-act=route]').onclick = () => this.choose();
    el.querySelector('[data-act=undo]').onclick = () => this.undo();
    el.querySelector('[data-act=done]').onclick = () => this.finishLine();
    el.querySelector('[data-act=cancel]').onclick = () => this.close();
    el.querySelector('[data-act=save]').onclick = () => this.save();
    addEventListener('resize', () => !el.hidden && this.draw());
  }

  async open(blob, meta, onSave) {
    this.blob = blob;
    this.meta = meta; // {area, lat, lng, suggestLr}
    this.onSave = onSave;
    this.img = await createImageBitmap(blob);
    this.view = { z: 1, x: 0, y: 0 };
    this.lines = [];
    this.cur = null; // {route, pts}
    this.el.hidden = false;
    this.el.querySelector('[name=topoName]').value = '';
    this.status('Tap “Pick route”, then tap along that route’s bolt line from bottom to top. Pinch to zoom in, drag to move.');
    this.draw();
  }
  close() { this.el.hidden = true; }

  status(s) { this.el.querySelector('.edStatus').textContent = s; }

  choose() {
    const near = this.cur?.route.lr ?? this.lines.at(-1)?.route.lr ?? this.meta.suggestLr;
    this.pickRoute(near, (route) => {
      if (this.cur?.pts.length >= 2) this.lines.push(this.cur);
      this.lines = this.lines.filter((l) => l.route.lr !== route.lr);
      this.cur = { route, pts: [] };
      this.status(`Drawing ${route.name}: tap from the base upward along its line. Tap “Done line” when finished.`);
      this.draw();
    });
  }

  // photo-fit geometry (pure: never touches the canvas)
  fit() {
    const c = this.canvas, dpr = devicePixelRatio || 1;
    const W = c.clientWidth, H = c.clientHeight;
    const s = Math.min(W / this.img.width, H / this.img.height);
    return { s, ox: (W - this.img.width * s) / 2, oy: (H - this.img.height * s) / 2, dpr };
  }

  // One finger: tap adds a point, drag pans. Two fingers: pinch to zoom (1×–10×).
  // Desktop: mouse wheel zooms.
  initGestures() {
    const c = this.canvas, ptrs = new Map();
    let g = null; // current gesture
    const local = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const pair = () => {
      const [a, b] = [...ptrs.values()];
      return { mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1 };
    };
    c.addEventListener('pointerdown', (e) => {
      try { c.setPointerCapture(e.pointerId); } catch { /* not essential */ }
      ptrs.set(e.pointerId, local(e));
      if (ptrs.size === 1) g = { start: local(e), v0: { ...this.view }, moved: false, multi: false };
      else if (ptrs.size === 2) { const p = pair(); g = { ...g, multi: true, mid0: p.mid, d0: p.d, v0: { ...this.view } }; }
    });
    c.addEventListener('pointermove', (e) => {
      if (!ptrs.has(e.pointerId) || !g) return;
      ptrs.set(e.pointerId, local(e));
      const v0 = g.v0;
      if (ptrs.size >= 2 && g.mid0) {
        const { mid, d } = pair();
        const z = Math.min(10, Math.max(1, (v0.z * d) / g.d0));
        // keep the photo point that was under the fingers' midpoint under it
        const px = (g.mid0[0] - v0.x) / v0.z, py = (g.mid0[1] - v0.y) / v0.z;
        this.view = this.clamp({ z, x: mid[0] - z * px, y: mid[1] - z * py });
        this.draw();
      } else if (ptrs.size === 1 && !g.multi) {
        const [x, y] = local(e), dx = x - g.start[0], dy = y - g.start[1];
        if (!g.moved && Math.hypot(dx, dy) > 8) g.moved = true;
        if (g.moved && v0.z > 1) { this.view = this.clamp({ z: v0.z, x: v0.x + dx, y: v0.y + dy }); this.draw(); }
      }
    });
    const end = (e) => {
      if (!ptrs.has(e.pointerId)) return;
      const p = ptrs.get(e.pointerId);
      ptrs.delete(e.pointerId);
      if (ptrs.size === 0) {
        if (g && !g.moved && !g.multi && e.type === 'pointerup') this.tap(p);
        g = null;
      } else if (g) {
        // one finger lifted from a pinch: continue as a pan from here, never as a tap
        g = { start: [...ptrs.values()][0], v0: { ...this.view }, moved: true, multi: true };
      }
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const [mx, my] = local(e), v = this.view;
      const z = Math.min(10, Math.max(1, v.z * Math.exp(-e.deltaY * 0.002)));
      const px = (mx - v.x) / v.z, py = (my - v.y) / v.z;
      this.view = this.clamp({ z, x: mx - z * px, y: my - z * py });
      this.draw();
    }, { passive: false });
  }

  // don't let the photo be dragged off screen
  clamp(v) {
    const W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    v.x = Math.min(0, Math.max(W - W * v.z, v.x));
    v.y = Math.min(0, Math.max(H - H * v.z, v.y));
    return v;
  }

  // canvas position → [0..1] photo coordinates
  toPhoto([sx, sy]) {
    const f = this.fit(), v = this.view;
    return [((sx - v.x) / v.z - f.ox) / f.s / this.img.width, ((sy - v.y) / v.z - f.oy) / f.s / this.img.height];
  }
  toCanvas([x, y]) {
    const f = this.fit(), v = this.view;
    return [v.x + v.z * (f.ox + x * this.img.width * f.s), v.y + v.z * (f.oy + y * this.img.height * f.s)];
  }

  tap(pt) {
    if (!this.cur) return this.choose();
    const [x, y] = this.toPhoto(pt);
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    this.cur.pts.push([x, y]);
    this.draw();
  }
  undo() {
    if (this.cur?.pts.length) this.cur.pts.pop();
    else if (this.lines.length) { this.cur = this.lines.pop(); }
    this.draw();
  }
  finishLine() {
    if (!this.cur || this.cur.pts.length < 2) return this.status('A line needs at least 2 points: base and top.');
    this.lines.push(this.cur);
    this.cur = null;
    this.status(`${this.lines.length} route${this.lines.length > 1 ? 's' : ''} drawn. Pick the next route, or Save. Draw every route in the photo if you can: missing lines make neighbours look like the only option.`);
    this.draw();
  }

  draw() {
    const f = this.fit(), c = this.canvas, g = c.getContext('2d');
    const pw = Math.round(c.clientWidth * f.dpr), ph = Math.round(c.clientHeight * f.dpr);
    if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph; }
    g.setTransform(f.dpr, 0, 0, f.dpr, 0, 0);
    g.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const v = this.view;
    g.imageSmoothingQuality = 'high';
    g.drawImage(this.img, v.x + v.z * f.ox, v.y + v.z * f.oy, this.img.width * f.s * v.z, this.img.height * f.s * v.z);
    const all = [...this.lines, ...(this.cur ? [this.cur] : [])];
    for (const l of all) drawLine(g, l.pts.map((p) => this.toCanvas(p)), l.route.name, l === this.cur);
    if (v.z > 1.01) {
      g.font = '600 12px -apple-system, Segoe UI, sans-serif';
      g.fillStyle = 'rgba(0,0,0,.7)'; g.fillRect(8, 8, 46, 20);
      g.fillStyle = '#fff'; g.textAlign = 'left'; g.fillText(v.z.toFixed(1) + '×', 14, 22);
    }
  }

  async save() {
    if (this.cur?.pts.length >= 2) this.lines.push(this.cur);
    this.cur = null;
    if (this.lines.length < 1) return this.status('Draw at least one route line first.');
    const name = this.el.querySelector('[name=topoName]').value.trim() ||
      this.lines.map((l) => l.route.name).sort().slice(0, 2).join(' / ');
    const t = {
      id: 'topo-' + Date.now().toString(36),
      name, area: this.meta.area, created: new Date().toISOString(),
      lat: this.meta.lat, lng: this.meta.lng,
      w: this.img.width, h: this.img.height, blob: this.blob,
      routes: this.lines.map((l) => ({ id: l.route.id, lr: l.route.lr, name: l.route.name, pts: l.pts })),
    };
    await saveTopo(t);
    this.close();
    this.onSave(t);
  }
}

export function drawLine(g, pts, label, hot, alpha = 1) {
  if (!pts.length) return;
  g.save();
  g.globalAlpha = alpha;
  g.lineJoin = g.lineCap = 'round';
  g.beginPath();
  pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.strokeStyle = 'rgba(0,0,0,.7)'; g.lineWidth = hot ? 9 : 6; g.stroke();
  g.strokeStyle = hot ? '#f5b335' : '#ffffff'; g.lineWidth = hot ? 5 : 3; g.stroke();
  for (const [x, y] of pts) { g.beginPath(); g.arc(x, y, hot ? 5 : 3, 0, 7); g.fillStyle = hot ? '#f5b335' : '#fff'; g.fill(); }
  // label at the top of the line
  const [lx, ly] = pts.reduce((a, b) => (b[1] < a[1] ? b : a));
  g.font = `${hot ? 600 : 500} ${hot ? 15 : 13}px -apple-system, Segoe UI, sans-serif`;
  const w = g.measureText(label).width + 12;
  g.fillStyle = hot ? '#f5b335' : 'rgba(0,0,0,.75)';
  g.fillRect(lx - w / 2, ly - 28, w, 22);
  g.fillStyle = hot ? '#111' : '#fff';
  g.textAlign = 'center';
  g.fillText(label, lx, ly - 12);
  g.restore();
}
