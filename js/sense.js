// Phone orientation → which way the back camera points.
//
// Accuracy notes:
// - The magnetic compass on a phone wanders by several degrees and is thrown off by
//   nearby metal (bolts, carabiners, car). Neighbouring routes can be only a few
//   degrees apart, so we do NOT use it for aiming.
// - Instead we use the gyroscope-fused orientation (deviceorientation alpha/beta/gamma),
//   which is smooth and precise over minutes but has an arbitrary zero. That's fine,
//   because calibration ("this is route X") ties it to the wall.
// - The compass is only used to carry a calibration over a page reload, and such a
//   restored calibration must be re-verified before results count as reliable.

const D = Math.PI / 180;
export const norm = (d) => ((d % 360) + 360) % 360;
export const diff = (a, b) => ((a - b + 540) % 360) - 180; // signed a-b

export const sense = {
  az: null,          // camera azimuth in the session's gyro frame (deg)
  pitch: 0,          // camera elevation (deg, + = looking up)
  jitter: 0,         // std-dev of az over the last second (deg): hand shake
  compass: null,     // magnetic heading, iOS only, for restoring calibration
  compassOffset: null, // filtered (compass - az)
  simulated: false,
  ok: false,         // true once real sensor data arrives
};

const samples = []; // [t, az]

// Back-camera direction from W3C Euler angles (Z-X'-Y'' intrinsic), world x=E, y=N, z=up.
function camera(alpha, beta, gamma) {
  const cA = Math.cos(alpha * D), sA = Math.sin(alpha * D);
  const cB = Math.cos(beta * D), sB = Math.sin(beta * D);
  const cG = Math.cos(gamma * D), sG = Math.sin(gamma * D);
  const vx = -(cA * sG + cG * sA * sB);
  const vy = -(sA * sG - cA * cG * sB);
  const vz = -cB * cG;
  return { az: norm(Math.atan2(vx, vy) / D), pitch: Math.asin(Math.max(-1, Math.min(1, vz))) / D, vz };
}

function push(az, now) {
  samples.push([now, az]);
  while (samples.length && now - samples[0][0] > 1000) samples.shift();
  // circular mean of the last 120 ms for a steady reading, std-dev over 1 s for jitter
  let sx = 0, sy = 0, n = 0;
  for (const [t, a] of samples) if (now - t <= 120) { sx += Math.cos(a * D); sy += Math.sin(a * D); n++; }
  const mean = norm(Math.atan2(sy / n, sx / n) / D);
  let v = 0;
  for (const [, a] of samples) v += diff(a, mean) ** 2;
  sense.jitter = Math.sqrt(v / samples.length);
  sense.az = mean;
}

function onOrient(e) {
  if (e.alpha == null || e.beta == null || e.gamma == null) return;
  const c = camera(e.alpha, e.beta, e.gamma);
  sense.ok = true;
  sense.simulated = false;
  sense.pitch = c.pitch;
  sense.steep = Math.abs(c.vz) > 0.9; // pointing almost straight up/down: azimuth unreliable
  push(c.az, performance.now());
  if (typeof e.webkitCompassHeading === 'number' && e.webkitCompassAccuracy >= 0) {
    sense.compass = e.webkitCompassHeading;
    const off = diff(e.webkitCompassHeading, c.az);
    sense.compassOffset = sense.compassOffset == null ? off : norm(sense.compassOffset + diff(off, sense.compassOffset) * 0.02);
  }
}

export async function startSensors(onProblem) {
  if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) {
    try {
      if ((await DeviceOrientationEvent.requestPermission()) !== 'granted')
        onProblem('Motion access was denied. In Settings › Apps › Safari, allow Motion & Orientation Access, then reload.');
    } catch (err) { onProblem('Motion permission failed: ' + err.message); }
  }
  // 'deviceorientation' (not the absolute variant) gives the gyro-fused, non-magnetic frame on iOS.
  window.addEventListener('deviceorientation', onOrient, true);
  setTimeout(() => { if (!sense.ok) { sense.simulated = true; sense.az = 90; sense.jitter = 0; } }, 1500);
}

export function setSimulated(az) {
  sense.az = norm(az);
  sense.jitter = 0;
}
