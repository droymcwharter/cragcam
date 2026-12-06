// Sensor-mode calibration: maps camera direction → position along the wall.
//
// You tag routes you know ("anchors"). Each anchor pins a route's left-to-right index
// to a direction. Between anchors we interpolate; outside them we extrapolate (less
// trustworthy). Every estimate comes with an uncertainty in "routes", and the app
// only names a single route when the whole 95% range stays inside that route's band.

import { diff, norm } from './sense.js';

const AIM_DEG = 0.6;        // how precisely a person centres the crosshair on a route
const DRIFT_DEG_MIN = 0.15; // gyro drift allowance per minute since last anchor
export const MOVE_LIMIT_M = 40; // calibration is only valid near where it was made

export function distM(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export class Calibration {
  constructor() {
    this.anchors = [];   // sorted by lr: {lr, u (unwrapped deg, increasing), compassAz, lat, lng}
    this.verified = false; // anchors are in this session's gyro frame
    this.lastTouch = Date.now();
    this.spacing = 0.8;  // guess (deg/route) when only one anchor exists
  }

  // ----- persistence -----
  toJSON() {
    return { anchors: this.anchors.map(({ lr, u, compassAz, lat, lng }) => ({ lr, u, compassAz, lat, lng })), spacing: this.spacing };
  }
  // After a reload the gyro frame has a new zero. Keep the *shape* (relative angles) and
  // rotate it using the compass if we have one; it stays unverified until one new tag.
  restore(saved, compassOffset) {
    if (!saved || !saved.anchors?.length) return;
    this.spacing = saved.spacing || this.spacing;
    this.anchors = saved.anchors;
    const a0 = this.anchors[0];
    if (compassOffset != null && a0.compassAz != null) {
      const shift = diff(a0.compassAz - compassOffset, a0.u);
      this.anchors.forEach((a) => (a.u += shift));
    }
    this.verified = false;
  }

  reset() { this.anchors = []; this.verified = false; }

  get range() {
    const a = this.anchors;
    return a.length ? [a[0].lr, a[a.length - 1].lr] : null;
  }

  unwrap(az) {
    const a = this.anchors;
    const mid = (a[0].u + a[a.length - 1].u) / 2;
    return mid + diff(az, norm(mid));
  }

  // ----- tagging a route -----
  // Returns {ok, msg, residual?}
  addAnchor(route, az, pos, compassOffset) {
    const anchor = { lr: route.lr, u: az, compassAz: compassOffset != null ? norm(az + compassOffset) : null, lat: pos?.lat, lng: pos?.lng };
    let msg = '';

    if (this.anchors.length && !this.verified) {
      // Re-base a restored calibration: rotate everything so this tag fits exactly.
      const pred = this.bearingOf(route.lr);
      const shift = diff(az, pred);
      this.anchors.forEach((a) => (a.u += shift));
      this.verified = true;
      this.lastTouch = Date.now();
      return { ok: true, msg: `Calibration restored and lined up on ${route.name}. Tag one more route to double-check.` };
    }

    if (this.anchors.length) {
      anchor.u = this.unwrap(az);
      // check: how far off was the prediction here?
      const est = this.locate(az, 0);
      if (this.anchors.length >= 2 && route.lr > this.range[0] && route.lr < this.range[1]) {
        const residual = route.lr - est.p;
        msg = Math.abs(residual) <= 0.5
          ? `Check passed: prediction was off by ${Math.abs(residual).toFixed(1)} routes.`
          : `Prediction here was off by ${Math.abs(residual).toFixed(1)} routes. Corrected now; tag more routes nearby.`;
      }
    }

    // must keep left-to-right order: routes further right must be further clockwise
    const others = this.anchors.filter((a) => a.lr !== route.lr);
    const left = others.filter((a) => a.lr < route.lr).pop();
    const right = others.find((a) => a.lr > route.lr);
    if ((left && anchor.u <= left.u + 0.05) || (right && anchor.u >= right.u - 0.05)) {
      return {
        ok: false,
        msg: `That doesn't fit: “${route.name}” should be ${left && anchor.u <= left.u ? 'right' : 'left'} of where you're aiming, based on your other tags. ` +
          'Either one of the tags is the wrong route, or the route order in the data is wrong here. Re-check before trusting any result; you can reset calibration in settings.',
      };
    }

    this.anchors = [...others, anchor].sort((a, b) => a.lr - b.lr);
    this.verified = true;
    this.lastTouch = Date.now();
    return { ok: true, msg: msg || (this.anchors.length === 1 ? 'Tagged. Now tag a second route well to the left or right.' : 'Tagged.') };
  }

  // direction (session frame) of a route by index, for drawing labels
  bearingOf(lr) {
    const a = this.anchors;
    if (!a.length) return null;
    if (a.length === 1) return norm(a[0].u + (lr - a[0].lr) * this.spacing);
    let j = a.findIndex((x) => x.lr > lr) - 1;
    if (j < 0) j = lr < a[0].lr ? 0 : a.length - 2;
    j = Math.min(Math.max(j, 0), a.length - 2);
    const p = a[j], q = a[j + 1];
    return norm(p.u + ((lr - p.lr) * (q.u - p.u)) / (q.lr - p.lr));
  }

  // Where along the wall is the camera pointing?
  // → {p: fractional route index, sigma: 1-σ uncertainty in routes, flags: []}
  locate(az, jitter, pos) {
    const a = this.anchors, flags = [];
    if (!a.length) return null;
    const minutes = (Date.now() - this.lastTouch) / 60000;
    const extraDeg2 = AIM_DEG ** 2 * 2 + jitter ** 2 + (DRIFT_DEG_MIN * minutes) ** 2;
    if (!this.verified) flags.push('restored');
    if (pos && a[0].lat != null && distM(pos, a[0]) > MOVE_LIMIT_M) flags.push('moved');
    if (minutes > 15) flags.push('stale');

    if (a.length === 1) {
      const u = a[0].u + diff(az, norm(a[0].u));
      const p = a[0].lr + (u - a[0].u) / this.spacing;
      const d = Math.abs(p - a[0].lr);
      flags.push('one-anchor');
      return { p, sigma: Math.sqrt(extraDeg2 / this.spacing ** 2 + 0.16 * d + 0.04), flags };
    }

    const u = this.unwrap(az);
    let j = a.findIndex((x) => x.u > u) - 1;
    let outside = false;
    if (j < 0) { j = u < a[0].u ? 0 : a.length - 2; outside = true; }
    if (j > a.length - 2) { j = a.length - 2; outside = true; }
    const pA = a[j], pB = a[j + 1];
    const dpr = (pB.u - pA.u) / (pB.lr - pA.lr); // degrees per route on this stretch
    const p = pA.lr + (u - pA.u) / dpr;
    let interp;
    if (outside || p < a[0].lr || p > a[a.length - 1].lr) {
      flags.push('extrapolated');
      const d = p < a[0].lr ? a[0].lr - p : p - a[a.length - 1].lr;
      interp = 0.3 * Math.sqrt(d);
    } else {
      // uncertainty peaks midway between anchors (spacing varies route to route)
      const L = pB.lr - pA.lr, d = p - pA.lr;
      interp = 0.2 * Math.sqrt((d * (L - d)) / L);
    }
    return { p, sigma: Math.sqrt(extraDeg2 / dpr ** 2 + interp ** 2), flags, dpr };
  }
}

// Turn an estimate into something safe to show.
// Only says "likely <route>" when the 95% range sits inside one route's band and
// nothing (moved, unverified, one tag, extrapolating) undermines it.
export function judge(est, routes, extraFlags = []) {
  if (!est) return null;
  const flags = [...est.flags, ...extraFlags];
  const byLr = new Map(routes.map((r) => [r.lr, r]));
  const maxLr = routes[routes.length - 1].lr;
  const nearest = Math.round(est.p);
  const band = 0.5 - Math.abs(est.p - nearest);
  const lo = Math.max(0, Math.round(est.p - 2 * est.sigma));
  const hi = Math.min(maxLr, Math.round(est.p + 2 * est.sigma));
  const candidates = [];
  for (let i = lo; i <= hi; i++) if (byLr.has(i)) candidates.push(byLr.get(i));
  const blocking = flags.some((f) => ['restored', 'moved', 'one-anchor', 'steep'].includes(f));
  const tight = 2 * est.sigma < band;
  return {
    route: byLr.get(Math.min(Math.max(nearest, 0), maxLr)) || null,
    candidates,
    level: tight && !blocking && candidates.length <= 1 ? 'likely' : 'uncertain',
    flags,
    sigma: est.sigma,
    offWall: est.p < -1.5 || est.p > maxLr + 1.5,
  };
}
