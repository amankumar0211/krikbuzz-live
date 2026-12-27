// Service worker: app shell is cached for offline use. Match data is network-first with a cache
// fallback, so the last scorecard stays readable when the network drops. Auth, chat and ask are never cached.
const SHELL = 'kb-shell-v4';
const DATA = 'kb-data-v3';
const SHELL_ASSETS = ['/', '/index.html', '/manifest.json', '/icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith('kb-shell-') && key !== SHELL).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (url.pathname.startsWith('/api/matches/')) {
    // Network first. The cache write is awaited inside respondWith so the browser keeps the worker alive until it lands.
    e.respondWith((async () => {
      try {
        const res = await fetch(e.request);
        if (res.ok) {
          const cache = await caches.open(DATA);
          await cache.put(e.request, res.clone());
        }
        return res;
      } catch {
        const cached = await caches.match(e.request);
        return cached || new Response(
          JSON.stringify({ error: 'offline', message: 'No saved data yet' }),
          { status: 503, headers: { 'content-type': 'application/json' } }
        );
      }
    })());
    return;
  }
  if (url.pathname.startsWith('/api/')) return; // never cache auth, chat or ask

  e.respondWith(caches.match(e.request).then((cached) => cached || fetch(e.request)));
});

self.addEventListener('push', (e) => {
  let data = { title: 'Krikbuzz Live', body: 'Match update' };
  try { data = e.data.json(); } catch { /* keep default */ }
  e.waitUntil(self.registration.showNotification(data.title, { body: data.body, icon: '/icon.svg', tag: 'kb-wicket' }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.openWindow('/'));
});
