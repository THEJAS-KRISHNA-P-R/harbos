const SHELL_CACHE = 'harbouros-shell-v2';
const ASSET_CACHE = 'harbouros-assets-v2';
const SHELL_URLS = ['/', '/manifest.webmanifest', '/favicon.svg', '/pwa-192x192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS).catch(() => undefined))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && k !== ASSET_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache authenticated API traffic, SSE streams, or health probes
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/healthz' ||
    url.pathname === '/readyz'
  ) {
    return;
  }

  // Navigation requests: network-first with cached route + root shell fallback for offline reload
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copyRoot = res.clone();
            const copyPath = res.clone();
            event.waitUntil(
              caches
                .open(SHELL_CACHE)
                .then((c) => Promise.all([c.put('/', copyRoot), c.put(url.pathname, copyPath)]))
                .catch(() => undefined)
            );
          }
          return res;
        })
        .catch(() =>
          caches
            .match(url.pathname)
            .then((byPath) => byPath || caches.match('/'))
            .then((cached) => cached || Response.error())
        )
    );
    return;
  }

  // Immutable built assets: stale-while-revalidate
  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname.endsWith('.png') ||
    url.pathname.endsWith('.svg') ||
    url.pathname.endsWith('.woff2') ||
    url.pathname.endsWith('.webmanifest')
  ) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const networkFetch = fetch(req)
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              event.waitUntil(
                caches.open(ASSET_CACHE).then((c) => c.put(req, copy)).catch(() => undefined)
              );
            }
            return res;
          })
          .catch(() => cached || Response.error());
        return cached || networkFetch;
      })
    );
    return;
  }

  // Same-origin JS/CSS/TS module fetches (supports offline reload in both dev and prod shells)
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          event.waitUntil(
            caches.open(ASSET_CACHE).then((c) => c.put(req, copy)).catch(() => undefined)
          );
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || Response.error()))
  );
});
