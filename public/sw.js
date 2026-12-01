// FlowRide service worker: makes the site installable and shows an offline page.
// API responses (which contain personal data) are never cached.
const CACHE = 'flowride-v2';
const SHELL = ['/', '/offline.html', '/icon.svg', '/manifest.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  if (e.request.mode === 'navigate') {
    // Network first for pages, so people always get the latest version.
    e.respondWith(fetch(e.request).then(res => {
      const copy = res.clone(); caches.open(CACHE).then(c => c.put('/', copy)); return res;
    }).catch(() => caches.match('/').then(r => r || caches.match('/offline.html'))));
    return;
  }
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/')) {
    // Fingerprinted assets: cache first.
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
      const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return res;
    })));
  }
});

// Alerts. Pushes arrive empty on purpose: no names or details pass through push servers
// or show on a locked screen. Tapping opens My rides, which loads the details securely.
self.addEventListener('push', e => {
  e.waitUntil(self.registration.showNotification('FlowRide', {
    body: 'You have an update on your lift. Tap to see it.',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: 'flowride-update',
    renotify: true,
    data: { url: '/me' },
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const open = list.find(c => new URL(c.url).origin === location.origin);
    if (open) { open.navigate('/me').catch(() => {}); return open.focus(); }
    return self.clients.openWindow('/me');
  }));
});
