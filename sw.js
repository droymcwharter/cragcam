// Offline support: Shelf Road has spotty signal, so cache the app, route data and the
// image-matching library.
const CACHE = 'cragcam-v3';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'manifest.json', 'icon.svg', 'cv-worker.js',
  'js/sense.js', 'js/calib.js', 'js/topo.js', 'js/match.js', 'data/cactus-cliff.json', 'data/topos/index.json'];
const CV = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js';

self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) =>
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== 'cragcam-lib').map((k) => caches.delete(k)))).then(() => self.clients.claim())));

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = e.request.url;
  if (url === CV) {
    // big and versioned: cache first, keep across app updates
    e.respondWith(caches.open('cragcam-lib').then(async (c) => (await c.match(url)) || fetch(url).then((res) => { if (res.ok) c.put(url, res.clone()); return res; })));
    return;
  }
  if (new URL(url).origin !== location.origin) return;
  // app files: network first so updates show up, cache when offline
  e.respondWith(
    fetch(e.request)
      .then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return res; })
      .catch(() => caches.match(e.request))
  );
});
