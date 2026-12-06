// Talks to cv-worker.js: sends topo photos once, then camera frames a few times a second.

const TOPO_MAX = 960;  // topo photos are matched at this size (long side)
const FRAME_MAX = 640; // camera frames are matched at this size

function toImageData(src, sw, sh, max) {
  const s = Math.min(1, max / Math.max(sw, sh));
  const w = Math.round(sw * s), h = Math.round(sh * s);
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(src, 0, 0, w, h);
  return { data: g.getImageData(0, 0, w, h), scale: s };
}

export class Matcher {
  constructor() {
    this.state = 'off'; // off | loading | ready | failed
    this.busy = false;
    this.seq = 0;
    this.topoInfo = new Map(); // id -> {features, scale}
    this.onResult = () => {};
    this.onState = () => {};
  }

  start() {
    if (this.state !== 'off') return;
    this.state = 'loading'; this.onState();
    this.worker = new Worker('cv-worker.js');
    this.worker.onmessage = (e) => this.msg(e.data);
    this.worker.onerror = (e) => { this.state = 'failed'; this.error = e.message; this.onState(); };
    this.worker.postMessage({ type: 'init' });
    this.pending = [];
  }

  msg(m) {
    if (m.type === 'ready') {
      this.state = 'ready'; this.onState();
      this.pending.forEach((p) => this.worker.postMessage(p.msg, [p.msg.image.data.buffer]));
      this.pending = [];
    } else if (m.type === 'topoReady') {
      const i = this.topoInfo.get(m.id); if (i) i.features = m.features;
      this.onState();
    } else if (m.type === 'result') {
      const job = this.job; this.busy = false;
      if (job && m.seq === job.seq) this.onResult({ ...m, frameScale: job.scale, az: job.az, t: job.t });
    } else if (m.type === 'error') {
      this.busy = false;
      console.warn('matcher:', m.message);
      if (this.state === 'loading') { this.state = 'failed'; this.error = m.message; this.onState(); }
    }
  }

  async addTopo(t) {
    const bmp = await createImageBitmap(t.blob);
    const { data, scale } = toImageData(bmp, bmp.width, bmp.height, TOPO_MAX);
    this.topoInfo.set(t.id, { scale, features: null });
    const msg = { type: 'addTopo', id: t.id, image: data };
    if (this.state === 'ready') this.worker.postMessage(msg, [data.data.buffer]);
    else this.pending.push({ msg });
  }
  removeTopo(id) {
    this.topoInfo.delete(id);
    if (this.worker) this.worker.postMessage({ type: 'removeTopo', id });
  }

  // grab the current camera frame and ask the worker to find any of `ids` in it
  tick(video, ids, az) {
    if (this.state !== 'ready' || this.busy || !ids.length || !video.videoWidth) return;
    const { data, scale } = toImageData(video, video.videoWidth, video.videoHeight, FRAME_MAX);
    this.busy = true;
    this.job = { seq: ++this.seq, scale, az, t: performance.now() };
    this.worker.postMessage({ type: 'match', seq: this.seq, ids, image: data }, [data.data.buffer]);
  }

  // test hook: match an arbitrary image source
  testFrame(src, w, h, ids) {
    const { data, scale } = toImageData(src, w, h, FRAME_MAX);
    this.busy = true;
    this.job = { seq: ++this.seq, scale, az: null, t: performance.now() };
    this.worker.postMessage({ type: 'match', seq: this.seq, ids, image: data }, [data.data.buffer]);
  }
}
