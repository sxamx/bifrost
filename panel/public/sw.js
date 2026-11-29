/* Bifrost Panel Service Worker — Hardened Static-Only Shell Cache (UI-02) */
const CACHE_NAME = 'bifrost-shell-v2';
const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
];

const OFFLINE_HTML = `<!doctype html>
<html lang="es">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Bifrost — Sin conexión</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0d10; color: #f3f4f6; padding: 24px; }
      main { max-width: 420px; text-align: center; }
      h1 { font-size: 1.25rem; margin: 0 0 8px; }
      p { color: #9ca3af; font-size: 0.92rem; line-height: 1.5; margin: 0 0 16px; }
      button { background: #3b82f6; color: #fff; border: 0; border-radius: 8px; padding: 10px 16px; font-weight: 600; cursor: pointer; }
    </style>
  </head>
  <body>
    <main>
      <h1>Bifrost no está accesible</h1>
      <p>No se pudo contactar con el servidor de Bifrost. Verifica tu conexión o si el servicio se está reiniciando e inténtalo nuevamente.</p>
      <button type="button" onclick="window.location.reload()">Reintentar</button>
    </main>
  </body>
</html>`;

function isCacheableResponse(res) {
  if (!res || !res.ok || res.status !== 200 || res.type !== 'basic') {
    return false;
  }
  const cacheControl = (res.headers.get('cache-control') || '').toLowerCase();
  if (cacheControl.includes('no-store')) {
    return false;
  }
  return true;
}

function isHtmlResponse(res) {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return ct.includes('text/html');
}

function safeCachePut(cache, request, response) {
  try {
    return cache.put(request, response).catch(() => undefined);
  } catch {
    return Promise.resolve(undefined);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(
          PRECACHE_URLS.map((url) =>
            fetch(url, { cache: 'reload' })
              .then((res) => (isCacheableResponse(res) ? safeCachePut(cache, url, res) : undefined))
              .catch(() => undefined)
          )
        )
      )
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.map((key) => (key !== CACHE_NAME ? caches.delete(key) : Promise.resolve(false)))
        )
      )
      .then(() => self.clients.claim())
      .catch(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function isForbiddenPath(pathname) {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/v1' ||
    pathname.startsWith('/v1/') ||
    pathname === '/install-node.sh'
  );
}

function isStaticCacheablePath(pathname) {
  return (
    pathname.startsWith('/assets/') ||
    pathname.startsWith('/icons/') ||
    pathname === '/manifest.webmanifest'
  );
}

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Security Rule: NEVER intercept non-GET, Range, or explicit no-store requests
  const reqCacheControl = (req.headers.get('cache-control') || '').toLowerCase();
  if (
    req.method !== 'GET' ||
    req.headers.has('range') ||
    req.cache === 'no-store' ||
    reqCacheControl.includes('no-store')
  ) {
    return;
  }

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  // Only handle same-origin HTTP(S) requests
  if (url.origin !== self.location.origin) {
    return;
  }

  // Strict Security Rule: NEVER intercept or cache /api/*, /v1/*, or scripts
  if (isForbiddenPath(url.pathname)) {
    return;
  }

  // SPA Navigation: Network-First with resilient /index.html & offline fallback
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((networkRes) => {
          if (isCacheableResponse(networkRes) && isHtmlResponse(networkRes)) {
            const copy = networkRes.clone();
            event.waitUntil(
              caches
                .open(CACHE_NAME)
                .then((cache) => safeCachePut(cache, '/index.html', copy))
                .catch(() => undefined)
            );
          }
          return networkRes;
        })
        .catch(() =>
          caches
            .open(CACHE_NAME)
            .then((cache) =>
              cache.match('/index.html').then((cached) => cached || cache.match('/'))
            )
            .catch(() => undefined)
            .then(
              (fallback) =>
                fallback ||
                new Response(OFFLINE_HTML, {
                  status: 503,
                  statusText: 'Service Unavailable',
                  headers: { 'Content-Type': 'text/html; charset=utf-8' },
                })
            )
        )
    );
    return;
  }

  // Static Shell Assets: Stale-While-Revalidate (with guaranteed valid Response)
  if (isStaticCacheablePath(url.pathname)) {
    event.respondWith(
      caches
        .open(CACHE_NAME)
        .then((cache) =>
          cache.match(req).then((cachedRes) => {
            const networkFetch = fetch(req)
              .then((networkRes) => {
                if (isCacheableResponse(networkRes)) {
                  const copy = networkRes.clone();
                  event.waitUntil(safeCachePut(cache, req, copy));
                }
                return networkRes;
              })
              .catch(() => null);

            if (cachedRes) {
              event.waitUntil(networkFetch);
              return cachedRes;
            }

            return networkFetch.then(
              (res) =>
                res ||
                new Response('', {
                  status: 503,
                  statusText: 'Offline',
                })
            );
          })
        )
        .catch(() =>
          fetch(req).catch(
            () =>
              new Response('', {
                status: 503,
                statusText: 'Offline',
              })
          )
        )
    );
  }
});
