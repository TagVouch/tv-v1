const CACHE_VERSION = 'tagvouch-v22';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './assets/css/tokens.css',
  './assets/css/app.css',
  './assets/icons/logo.svg',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/icon-maskable-512.png',
  './assets/icons/apple-touch-icon.png',
  './assets/icons/favicon.ico',
  './assets/vendor/sql.js/sql-wasm.js',
  './assets/vendor/sql.js/sql-wasm.wasm',
  './assets/vendor/html5-qrcode/html5-qrcode.min.js',
  './assets/js/main.js',
  './assets/js/ui/dom.js',
  './assets/js/ui/icons.js',
  './assets/js/core/schema.js',
  './assets/js/core/db.js',
  './assets/js/core/auth.js',
  './assets/js/core/payload.js',
  './assets/js/core/ndef.js',
  './assets/js/core/scan-engine.js',
  './assets/js/core/nfc.js',
  './assets/js/core/barcode.js',
  './assets/js/core/wedge.js',
  './assets/js/core/photo.js',
  './assets/js/core/csv.js',
  './assets/js/core/backup.js',
  './assets/js/core/store.js',
  './assets/js/core/secrets.js',
  './assets/js/core/local-store.js',
  './assets/js/core/offline-cache.js',
  './assets/js/core/remote-store.js',
  './assets/js/core/storage-manager.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(() => caches.match('./index.html'))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response.ok && url.pathname.includes('/assets/')) {
          const clone = response.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(request, clone));
        }
        return response;
      });
    })
  );
});
