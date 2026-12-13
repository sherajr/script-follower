// Keeps the installed app (iPad Home Screen) working with no internet.
// Every file comes from this version's cache. "Make iPad Site.bat" stamps VERSION, so when a new
// version is published the iPad downloads the whole set in the background and uses it from the
// next launch on (never a mix of old and new files).
const VERSION = 'b354d4c9c515';
const CACHE = 'script-follower-' + VERSION;
const FILES = [
  'index.html', 'core.js', 'manifest.webmanifest',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
  'pdfjs/pdf.min.js', 'pdfjs/pdf.worker.min.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('script-follower-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/engine.json')) return;          // the laptop engine check: always live
  const key = req.mode === 'navigate' ? 'index.html' : req;
  e.respondWith(caches.open(CACHE).then((cache) => cache.match(key, { ignoreSearch: true }).then((hit) =>
    hit || fetch(req).catch(() => new Response('Script Follower is offline and this file is not saved on the device.',
      { status: 503, headers: { 'Content-Type': 'text/plain' } })))));
});
