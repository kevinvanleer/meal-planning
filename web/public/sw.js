const version = new URL(self.location.href).searchParams.get('v');
const shellCache = `cumin-shell-${version}`;
const apiCache = `cumin-api-${version}`;
const shellFiles = ['/', '/manifest.webmanifest', '/icon.svg'];
const cachedReads = /^\/api\/(me$|weeks\/|recipes($|\/))/;

async function precache() {
  const cache = await caches.open(shellCache);
  const index = await fetch('/index.html', { cache: 'no-store' });
  const assets = [...(await index.clone().text()).matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)];
  await cache.put('/index.html', index);
  await cache.addAll([...shellFiles, ...assets.map((match) => match[1])]);
}

async function dropOldCaches() {
  const names = await caches.keys();
  await Promise.all(
    names.filter((name) => name !== shellCache && name !== apiCache).map((name) => caches.delete(name)),
  );
}

async function networkFirst(request) {
  const cache = await caches.open(apiCache);
  try {
    const response = await fetch(request);
    if (response.status === 200) await cache.put(request.url, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(request.url, { ignoreVary: true });
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(shellCache);
  const cached = await cache.match(request, { ignoreVary: true });
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

async function navigate(request) {
  try {
    return await fetch(request);
  } catch (error) {
    const cached = await caches.match('/index.html');
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(dropOldCaches().then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) {
    if (cachedReads.test(url.pathname)) event.respondWith(networkFirst(request));
  } else if (request.mode === 'navigate') {
    event.respondWith(navigate(request));
  } else if (url.pathname.startsWith('/assets/') || shellFiles.includes(url.pathname)) {
    event.respondWith(cacheFirst(request));
  }
});
