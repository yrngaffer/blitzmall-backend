// BlitzMall service worker
// Goal: instant launch on every device + automatic offline mode, while always
// preferring the live online server when a connection is available.
//
//  • App shell / page loads  -> network-first (latest build on reopen, cache if offline)
//  • API GET requests        -> network-first (fresh data, last-known data if offline)
//  • Hashed JS/CSS/images     -> stale-while-revalidate (served instantly, refreshed in bg)
//  • Product photos           -> downloaded once, then kept on the device
//
// A short network timeout means slow/low-end connections fall back to cache
// quickly instead of hanging on a blank screen.
//
// This is also the app's ONLY push worker: it carries the Firebase messaging
// code, and /firebase-messaging-sw.js just loads this file, so whichever URL an
// (old) page registers at '/', the worker is the same and they never swap.

// ---- Push notifications (web/PC) ----
// Loaded in try/catch: if the Firebase scripts can't be fetched (offline
// install, blocked CDN) the caching worker below still installs and works.
try {
  importScripts(
    '/firebase-config.js',
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-app-compat.js',
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-messaging-compat.js'
  );
  const cfg = self.BLITZ_FIREBASE_CONFIG || {};
  if (cfg.apiKey && self.firebase) {
    if (!self.firebase.apps.length) self.firebase.initializeApp(cfg);
    // When the tab is closed or in the background the SDK shows `notification`
    // messages by itself, so only draw data-only messages here — drawing the
    // others again would show them twice.
    self.firebase.messaging().onBackgroundMessage((payload) => {
      if (payload && payload.notification) return; // already shown by the SDK
      const data = (payload && payload.data) || {};
      if (!data.title && !data.body) return;
      const opts = { body: data.body || '', icon: '/logo192.png', badge: '/favicon.ico', data };
      if (data.tag) opts.tag = data.tag;
      return self.registration.showNotification(data.title || 'BlitzMall', opts);
    });
  }
} catch (err) {
  // No push on this install — offline caching is unaffected.
}

// Tapping a notification this worker or the page drew (foreground pushes,
// data-only pushes): tell an open BlitzMall tab which screen to show and focus
// it, or open the app at that screen. The SDK handles taps on its own
// notifications (those carry FCM_MSG) and sends the page 'notification-clicked'.
self.addEventListener('notificationclick', (event) => {
  const data = (event.notification && event.notification.data) || {};
  if (data.FCM_MSG) return;
  event.notification.close();
  const path = data.screen ? '/?screen=' + encodeURIComponent(data.screen)
    : data.tab ? '/?tab=' + encodeURIComponent(data.tab) : '/';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins.find((w) => { try { return new URL(w.url).origin === self.location.origin; } catch (_) { return false; } });
    if (win) {
      try { win.postMessage({ type: 'blitz-push-tap', data }); } catch (_) {}
      try { return await win.focus(); } catch (_) { return undefined; }
    }
    return self.clients.openWindow(path);
  })());
});

const BUILD = 'blitzmall-v' + new Date().toISOString().slice(0, 10); // daily cache bust
const SHELL = BUILD + '-shell';
const ASSETS = BUILD + '-assets';
const API_CACHE = BUILD + '-api';
// Not dated like the others: a photo's link changes when the photo does, so a
// kept copy never goes out of date and shouldn't be downloaded again each day.
const PHOTOS = 'blitzmall-photos';
const MAX_PHOTOS = 600;
const SHELL_URLS = ['/', '/index.html', '/manifest.json'];
const NET_TIMEOUT = 3500; // ms before falling back to cache on a slow network

// Install: pre-cache the core app shell so the very first offline open works.
self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(SHELL).then((c) => c.addAll(SHELL_URLS)).then(() => self.skipWaiting())
  );
});

// Activate: drop any caches from previous builds, then take control immediately.
self.addEventListener('activate', (e) => {
  const keep = [SHELL, ASSETS, API_CACHE, PHOTOS];
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const offlineJson = () => new Response(
  JSON.stringify({ error: 'Offline', offline: true }),
  { headers: { 'Content-Type': 'application/json' }, status: 503 }
);

// Try the network first; if it is slow, serve the cached copy after a timeout;
// if it fails entirely, serve cache (or the provided fallback).
const networkFirst = (request, cacheName, fallback) => {
  const fromNetwork = fetch(request).then((res) => {
    const clone = res.clone();
    caches.open(cacheName).then((c) => c.put(request, clone)).catch(() => {});
    return res;
  });
  const cacheOnTimeout = new Promise((resolve) => {
    setTimeout(() => caches.match(request).then((c) => { if (c) resolve(c); }), NET_TIMEOUT);
  });
  return Promise.race([fromNetwork, cacheOnTimeout])
    .catch(() => caches.match(request).then((c) => c || (fallback ? fallback() : Response.error())));
};

// Serve cache immediately (fast), update the cache in the background.
const staleWhileRevalidate = (request, cacheName) =>
  caches.match(request).then((cached) => {
    const network = fetch(request).then((res) => {
      const clone = res.clone();
      caches.open(cacheName).then((c) => c.put(request, clone)).catch(() => {});
      return res;
    }).catch(() => cached);
    return cached || network;
  });

// Product photos: the kept copy if there is one, otherwise download and keep it.
const keptPhoto = async (request) => {
  const cache = await caches.open(PHOTOS).catch(() => null); // storage full or blocked
  const kept = cache && await cache.match(request);
  if (kept) return kept;
  const res = await fetch(request);
  // A redirect means this link is old and points at the product's new photo.
  if (cache && res.ok && !res.redirected) {
    cache.put(request, res.clone()).then(async () => {
      const keys = await cache.keys(); // oldest first
      await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_PHOTOS)).map((k) => cache.delete(k)));
    }).catch(() => {});
  }
  return res;
};

self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET') return;

  let url;
  try { url = new URL(request.url); } catch (_) { return; }

  if (url.origin === self.location.origin && url.pathname.startsWith('/photos/')) {
    e.respondWith(keptPhoto(request));
    return;
  }

  // API: always go to the live server first, fall back to the last response.
  if (url.pathname.includes('/api/')) {
    e.respondWith(networkFirst(request, API_CACHE, offlineJson));
    return;
  }

  // Page loads / navigations: network-first so reopening shows the newest build.
  if (request.mode === 'navigate' || SHELL_URLS.includes(url.pathname)) {
    e.respondWith(networkFirst(request, SHELL, () =>
      caches.match('/index.html').then((c) => c || caches.match('/'))
    ));
    return;
  }

  // Everything else (hashed bundles, images, fonts): instant cache + bg refresh.
  e.respondWith(staleWhileRevalidate(request, ASSETS));
});
