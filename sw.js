// Bump VERSION (and APP_VERSION in js/version.js) with every release.
const VERSION = '2.12.9';
const CACHE = 'system-' + VERSION;
const ASSETS = [
  './', './index.html', './app.css', './manifest.webmanifest',
  './js/app.js', './js/engine.js', './js/program.js', './js/store.js', './js/sync.js', './js/characters.js', './js/version.js', './js/track.js', './js/owner.js', './js/effort.js', './js/library.js', './js/importer.js',
  './vendor/firebase.js',
  './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png', './icons/apple-touch-icon.png',
  './characters/hunter-1.jpg', './characters/hunter-2.jpg', './characters/hunter-3.jpg', './characters/hunter-4.jpg',
  './characters/hunter-1-face.jpg', './characters/hunter-2-face.jpg', './characters/hunter-3-face.jpg', './characters/hunter-4-face.jpg'
];

self.addEventListener('install', e => {
  // Do not take over on our own: the page shows an "update available" banner
  // and tells us when to switch.
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)));
});
self.addEventListener('message', e => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('system-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Only this app's own files. Network first so updates show up right away;
// the cached copy is the fallback when offline. Requests to Google/Firebase
// are never touched.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(new URL('./', self.location).pathname)) return;
  e.respondWith(
    caches.open(CACHE).then(cache =>
      cache.match(e.request, { ignoreSearch: true }).then(cached => {
        // App code comes from this version's cache so a half-updated mix can't happen;
        // pages (and anything not cached yet) go to the network first.
        if (cached && e.request.mode !== 'navigate') return cached;
        return fetch(e.request)
          .then(res => { if (res.ok && e.request.mode !== 'navigate') cache.put(e.request, res.clone()); return res; })
          .catch(() => cached || cache.match('./index.html'));
      })
    )
  );
});

// Push notifications (reminders, penalty notices, urgent quests).
self.addEventListener('push', e => {
  let p = {};
  try { p = e.data ? e.data.json() : {}; } catch (err) { p = {}; }
  const n = p.notification || (p.data && p.data.notification) || p.data || {};
  const url = (p.fcmOptions && p.fcmOptions.link) || (p.data && p.data.url) || './';
  e.waitUntil(self.registration.showNotification(n.title || 'THE SYSTEM', {
    body: n.body || '', icon: './icons/icon-192.png', badge: './icons/icon-192.png',
    tag: (p.data && p.data.tag) || n.tag || undefined, data: { url }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || './';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const w = list.find(c => c.url.startsWith(self.registration.scope));
    return w ? w.focus() : self.clients.openWindow(url);
  }));
});
