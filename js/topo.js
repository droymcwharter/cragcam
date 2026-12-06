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
    this.canvas.addEventListener('pointerdown', (e) => this.tap(e));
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
    this.lines = [];
    this.cur = null; // {route, pts}
    this.el.hidden = false;
    this.el.querySelector('[name=topoName]').value = '';
    this.status('Tap “Pick route”, then tap along that route’s bolt line from bottom to top.');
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

  fit() {
    const c = this.canvas, dpr = devicePixelRatio || 1;
    const W = c.clientWidth, H = c.clientHeight;
    if (c.width !== W * dpr) { c.width = W * dpr; c.height = H * dpr; }
    const s = Math.min(W / this.img.width, H / this.img.height);
    return { s, ox: (W - this.img.width * s) / 2, oy: (H - this.img.height * s) / 2, dpr };
  }

  tap(e) {
    if (!this.cur) return this.choose();
    const r = this.canvas.getBoundingClientRect(), f = this.fit();
    const x = (e.clientX - r.left - f.ox) / f.s / this.img.width;
    const y = (e.clientY - r.top - f.oy) / f.s / this.img.height;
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
    const f = this.fit(), g = this.canvas.getContext('2d');
    g.setTransform(f.dpr, 0, 0, f.dpr, 0, 0);
    g.clearRect(0, 0, this.canvas.width, this.canvas.height);
    g.drawImage(this.img, f.ox, f.oy, this.img.width * f.s, this.img.height * f.s);
    const P = ([x, y]) => [f.ox + x * this.img.width * f.s, f.oy + y * this.img.height * f.s];
    const all = [...this.lines, ...(this.cur ? [this.cur] : [])];
    for (const l of all) drawLine(g, l.pts.map(P), l.route.name, l === this.cur);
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
