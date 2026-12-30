const SHELL_CACHE = 'harbouros-shell-v3';
const ASSET_CACHE = 'harbouros-assets-v3';
const MAX_ASSET_CACHE_ENTRIES = 120;
const SHELL_URLS = ['/', '/manifest.webmanifest', '/favicon.svg', '/pwa-192x192.png'];

function logCacheMiss() {
  return undefined;
}

async function trimCache(cacheName, maxEntries) {
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const overflow = keys.length - maxEntries;
    await Promise.all(keys.slice(0, overflow).map((req) => cache.delete(req)));
  } catch {
    return undefined;
  }
}

function isImmutableBuiltAsset(pathname) {
  return pathname.startsWith('/assets/');
}

function isStaticShellAsset(pathname) {
  return (
    pathname.endsWith('.png') ||
    pathname.endsWith('.svg') ||
    pathname.endsWith('.woff2') ||
    pathname.endsWith('.webmanifest')
  );
}

function isScriptOrStyleModule(pathname) {
  return (
    pathname.endsWith('.js') ||
    pathname.endsWith('.mjs') ||
    pathname.endsWith('.css') ||
    pathname.endsWith('.ts') ||
    pathname.endsWith('.tsx')
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS).catch(logCacheMiss))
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

  // Navigation requests: network-first, updating only the canonical root SPA shell
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copyRoot = res.clone();
            event.waitUntil(
              caches
                .open(SHELL_CACHE)
                .then((c) => c.put('/', copyRoot))
                .catch(logCacheMiss)
            );
          }
          return res;
        })
        .catch(() =>
          caches
            .match('/')
            .then((cached) => cached || Response.error())
        )
    );
    return;
  }

  // Content-hashed Vite assets: cache-first (no redundant background revalidation fetch)
  if (isImmutableBuiltAsset(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req)
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              event.waitUntil(
                caches
                  .open(ASSET_CACHE)
                  .then((c) => c.put(req, copy))
                  .then(() => trimCache(ASSET_CACHE, MAX_ASSET_CACHE_ENTRIES))
                  .catch(logCacheMiss)
              );
            }
            return res;
          })
          .catch(() => Response.error());
      })
    );
    return;
  }

  // Unhashed icons/fonts/manifest: stale-while-revalidate with bounded cache
  if (isStaticShellAsset(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const networkFetch = fetch(req)
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              event.waitUntil(
                caches
                  .open(ASSET_CACHE)
                  .then((c) => c.put(req, copy))
                  .then(() => trimCache(ASSET_CACHE, MAX_ASSET_CACHE_ENTRIES))
                  .catch(logCacheMiss)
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

  // Same-origin JS/CSS/TS module fetches (supports offline reload in dev shells)
  if (isScriptOrStyleModule(url.pathname)) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            event.waitUntil(
              caches
                .open(ASSET_CACHE)
                .then((c) => c.put(req, copy))
                .then(() => trimCache(ASSET_CACHE, MAX_ASSET_CACHE_ENTRIES))
                .catch(logCacheMiss)
            );
          }
          return res;
        })
        .catch(() => caches.match(req).then((cached) => cached || Response.error()))
    );
  }
});
