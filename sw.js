/* Balloon Sky service worker — the sky opens even with no signal */
const V = 'balloon-sky-v2';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(V);
    await Promise.allSettled(SHELL.map((u) => c.add(new Request(u, { cache: 'reload' }))));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== V).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; /* Supabase / fonts go straight to the network */

  /* pages: network first, so a new deploy shows up, cache as the offline fallback */
  if (req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html')) {
    e.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const c = await caches.open(V);
        c.put(req, fresh.clone());
        return fresh;
      } catch (err) {
        const hit = await caches.match(req) || await caches.match('./index.html');
        if (hit) return hit;
        throw err;
      }
    })());
    return;
  }

  /* static bits: cache first */
  e.respondWith((async () => {
    const hit = await caches.match(req);
    if (hit) return hit;
    const fresh = await fetch(req);
    if (fresh && fresh.ok && fresh.type === 'basic') {
      const c = await caches.open(V);
      c.put(req, fresh.clone());
    }
    return fresh;
  })());
});

/* ---- share target: a photo shared from the Photos app lands here ----------
   The system file picker inside some in-app browsers never hands a file back to
   the page, but the OS share sheet talks to the service worker instead. The file
   is parked in the cache and the page collects it on boot. */
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'POST') return;
  const url = new URL(req.url);
  if (!url.pathname.endsWith('/share-target')) return;
  e.respondWith((async () => {
    try {
      const form = await req.formData();
      const file = form.get('photo');
      if (file && file.size) {
        const c = await caches.open(V + '-share');
        await c.put('/__shared-photo', new Response(file, {
          headers: { 'content-type': file.type || 'image/jpeg', 'x-name': encodeURIComponent(file.name || 'photo.jpg') }
        }));
      }
    } catch (err) { /* fall through to the app either way */ }
    return Response.redirect('./index.html?shared=photo', 303);
  })());
});
