// Image matching worker: finds a saved topo photo in the live camera frame.
// ORB features + ratio test + RANSAC homography. Runs off the main thread.
'use strict';
const CV_URL = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js';

let cv, orb, matcher, clahe;
const topos = new Map(); // id -> {kp: Float32Array [x,y,...], des: Mat, w, h}

async function init() {
  importScripts(CV_URL);
  let c = self.cv;
  if (c instanceof Promise) c = await c;
  if (!c.Mat) await new Promise((r) => (c.onRuntimeInitialized = r));
  cv = c;
  orb = new cv.ORB(1500);
  matcher = new cv.BFMatcher(cv.NORM_HAMMING, false);
  try { clahe = new cv.CLAHE(2.0, new cv.Size(8, 8)); } catch { clahe = null; }
  postMessage({ type: 'ready' });
}

// RGBA ImageData → contrast-normalised grey Mat (helps with sun vs shade)
function grey(img) {
  const rgba = cv.matFromImageData(img);
  const g = new cv.Mat();
  cv.cvtColor(rgba, g, cv.COLOR_RGBA2GRAY);
  rgba.delete();
  const out = new cv.Mat();
  if (clahe) clahe.apply(g, out); else cv.equalizeHist(g, out);
  g.delete();
  return out;
}

function features(img) {
  const g = grey(img);
  const kp = new cv.KeyPointVector();
  const des = new cv.Mat();
  const mask = new cv.Mat();
  orb.detectAndCompute(g, mask, kp, des);
  const pts = new Float32Array(kp.size() * 2);
  for (let i = 0; i < kp.size(); i++) { const p = kp.get(i).pt; pts[2 * i] = p.x; pts[2 * i + 1] = p.y; }
  g.delete(); kp.delete(); mask.delete();
  return { kp: pts, des };
}

function apply(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

// Reject geometrically silly homographies (mirror, twisted, wildly scaled).
function sane(H, t, fw, fh) {
  const q = [[0, 0], [t.w, 0], [t.w, t.h], [0, t.h]].map(([x, y]) => apply(H, x, y));
  if (q.some(([x, y]) => !isFinite(x) || !isFinite(y))) return null;
  let sign = 0, area = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = q[i], [bx, by] = q[(i + 1) % 4], [cx, cy] = q[(i + 2) % 4];
    const cross = (bx - ax) * (cy - by) - (by - ay) * (cx - bx);
    if (sign === 0) sign = Math.sign(cross);
    else if (Math.sign(cross) !== sign) return null; // not convex
    area += ax * by - bx * ay;
  }
  if (sign < 0) return null; // mirrored
  const ratio = Math.abs(area / 2) / (fw * fh);
  if (ratio < 0.02 || ratio > 60) return null;
  return q;
}

function match(frame, ids) {
  const f = features(frame);
  let best = null;
  if (f.kp.length >= 20) {
    for (const id of ids) {
      const t = topos.get(id);
      if (!t || t.des.rows < 20) continue;
      const knn = new cv.DMatchVectorVector();
      matcher.knnMatch(f.des, t.des, knn, 2);
      const src = [], dst = [];
      for (let i = 0; i < knn.size(); i++) {
        const m = knn.get(i);
        if (m.size() < 2) continue;
        const a = m.get(0), b = m.get(1);
        if (a.distance < 0.75 * b.distance) {
          src.push(t.kp[2 * a.trainIdx], t.kp[2 * a.trainIdx + 1]);
          dst.push(f.kp[2 * a.queryIdx], f.kp[2 * a.queryIdx + 1]);
        }
      }
      knn.delete();
      const good = src.length / 2;
      if (good < 12) { if (!best || best.inliers === 0) best = { id, good, inliers: 0 }; continue; }
      const s = cv.matFromArray(good, 1, cv.CV_32FC2, src);
      const d = cv.matFromArray(good, 1, cv.CV_32FC2, dst);
      const mask = new cv.Mat();
      const Hm = cv.findHomography(s, d, cv.RANSAC, 5, mask);
      let inliers = 0;
      if (!Hm.empty()) for (let i = 0; i < mask.rows; i++) inliers += mask.data[i] ? 1 : 0;
      const H = Hm.empty() ? null : Array.from(Hm.data64F);
      s.delete(); d.delete(); mask.delete(); Hm.delete();
      const quad = H && sane(H, t, frame.width, frame.height);
      if (H && quad && (!best || inliers > best.inliers)) best = { id, good, inliers, H, quad, tw: t.w, th: t.h };
      else if (!best) best = { id, good, inliers: 0 };
    }
  }
  f.des.delete();
  return best || { inliers: 0, good: 0, frameFeatures: f.kp.length / 2 };
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') await init();
    else if (m.type === 'addTopo') {
      const old = topos.get(m.id);
      if (old) old.des.delete();
      const f = features(m.image);
      topos.set(m.id, { kp: f.kp, des: f.des, w: m.image.width, h: m.image.height });
      postMessage({ type: 'topoReady', id: m.id, features: f.kp.length / 2 });
    } else if (m.type === 'removeTopo') {
      const t = topos.get(m.id);
      if (t) { t.des.delete(); topos.delete(m.id); }
    } else if (m.type === 'match') {
      const t0 = performance.now();
      const r = match(m.image, m.ids);
      postMessage({ type: 'result', seq: m.seq, ms: performance.now() - t0, ...r });
    }
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message || err), seq: m.seq });
  }
};
