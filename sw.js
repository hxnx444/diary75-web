const CACHE_NAME = 'diary75-pwa-v9';
const ASSETS_TO_CACHE = [
  './',
  './manifest.json',
  './public/css/styles.css',
  './public/js/app.js',
  './public/js/vault-sync.js',
  './public/js/mimi-organization.js',
  './public/js/drive-client.js',
  './public/js/browser-extractor.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS_TO_CACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== 'GET' ||
    url.pathname.includes('/api/') ||
    url.origin.includes('firestore.googleapis.com') ||
    url.origin.includes('firebasestorage.googleapis.com') ||
    url.origin.includes('googleapis.com') ||
    url.origin.includes('accounts.google.com') ||
    url.origin.includes('apis.google.com') ||
    url.origin.includes('firebaseapp.com') ||
    url.origin.includes('cdn.jsdelivr.net') ||
    url.origin.includes('cdn.sheetjs.com')
  ) {
    event.respondWith(fetch(event.request));
    return;
  }

  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
