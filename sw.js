const CACHE_NAME = 'diary75-pwa-v1';
const ASSETS_TO_CACHE = [
  '/Diary75_Web.html',
  '/manifest.json'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => {
      return cache.addAll(ASSETS_TO_CACHE);
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => {
      return Promise.all(
        keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  // Do not cache Firestore, Firebase Storage or API requests
  if (url.origin.includes('firestore.googleapis.com') ||
      url.origin.includes('firebasestorage.googleapis.com') ||
      url.origin.includes('googleapis.com') ||
      url.origin.includes('firebaseapp.com')) {
    event.respondWith(fetch(event.request));
    return;
  }

  event.respondWith(
    caches.match(event.request).then(cachedResponse => {
      if (cachedResponse) {
        return cachedResponse;
      }
      return fetch(event.request).then(networkResponse => {
        return networkResponse;
      }).catch(() => {
        // Fallback for offline navigation if needed
        if (event.request.mode === 'navigate') {
          return caches.match('/Diary75_Web.html');
        }
      });
    })
  );
});
