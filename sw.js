// Offline shell: cache the app's own files so the dashboard opens at the grill
// even with weak Wi-Fi. Live data (Home Assistant WebSocket, Bluetooth) is never cached.
const CACHE = 'grillhub-v3';
const SHELL = [
  './', 'app.html', 'css/app.css', 'icon.svg', 'manifest.webmanifest',
  'js/app.js', 'js/store.js', 'js/units.js', 'js/presets.js', 'js/analysis.js', 'js/alerts.js', 'js/chart.js',
  'js/sources/homeassistant.js', 'js/sources/chefiq-ble.js', 'js/sources/chefiq-decoder.js', 'js/sources/demo.js',
];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
));
// Network first (so updates show up), cache as fallback. Home Assistant serves
// /local with a 31-day max-age, so revalidate instead of trusting the HTTP cache.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.includes('/api/')) return;
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request)),
  );
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((cs) => (cs[0] ? cs[0].focus() : self.clients.openWindow('./'))));
});
