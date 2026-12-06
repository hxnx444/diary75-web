const CACHE_NAME = 'diary75-pwa-v2';
const ASSETS_TO_CACHE = [
  '/',
  '/manifest.json',
  '/css/styles.css',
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
    url.pathname.startsWith('/api/') ||
    url.origin.includes('firestore.googleapis.com') ||
    url.origin.includes('firebasestorage.googleapis.com') ||
    url.origin.includes('googleapis.com') ||
    url.origin.includes('firebaseapp.com')
  ) {
    event.respondWith(fetch(event.request));
    return;
  }

  // Network-first for app assets so updates are reflected immediately
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
