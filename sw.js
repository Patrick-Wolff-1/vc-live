// sw.js — network first, cache as the fallback: a new deploy is picked up whenever the
// iPad is online, and the app still opens in a classroom without Wi-Fi.
// Bump the version when the list of files changes.
const CACHE = 'vc-live-v1';
const CORE = ['./', './index.html', './live.html', './live.css', './live.js', './ear.js', './store.js',
  './spotter.js', './matcher.js'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // one missing file must not stop the others from being cached
      .then((cache) => Promise.all(CORE.map((url) => cache.add(url).catch(() => null))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('vc-live-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => null);
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: req.mode === 'navigate' })
        .then((hit) => hit || (req.mode === 'navigate' ? caches.match('./live.html') : undefined))
        .then((hit) => hit || new Response('Offline, and this file was not saved yet.', {
          status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }))),
  );
});
