// Galería · service worker: permite instalarla como app, abrirla sin conexión
// y recibir fotos desde "Compartir → Galería" en Android.
const VERSION = 'galeria-v28.3';
const BASE = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(BASE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  // solo se borran las copias viejas de la app (las fotos vistas y las miniaturas de WhatsApp se conservan)
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('galeria-v') && k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;               // Google (Drive/Apps Script) pasa directo
  // Fotos compartidas desde otra app: se guardan un momento y se abre la galería para revisarlas
  if (e.request.method === 'POST' && url.pathname.endsWith('/compartir')) {
    e.respondWith((async () => {
      const datos = await e.request.formData();
      const cache = await caches.open('compartidos');
      let n = 0;
      for (const f of datos.getAll('fotos')) {
        if (!f || !f.size) continue;
        await cache.put(`./compartido/${Date.now()}-${n++}`, new Response(f, {
          headers: { 'content-type': f.type || 'application/octet-stream', 'x-nombre': encodeURIComponent(f.name || 'foto.jpg'), 'x-fecha': String(f.lastModified || Date.now()) }
        }));
      }
      return Response.redirect(`./?compartido=${n}`, 303);
    })());
    return;
  }
  if (e.request.method !== 'GET') return;
  // La página: primero intenta la versión nueva; sin conexión usa la guardada
  if (e.request.mode === 'navigate') {
    // cache: 'no-cache' → siempre pregunta a GitHub si hay versión nueva (si no, el navegador usa una copia de hasta 10 min)
    e.respondWith(fetch(e.request.url, { cache: 'no-cache', credentials: 'same-origin' }).then((r) => { const c = r.clone(); caches.open(VERSION).then((k) => k.put('./index.html', c)); return r; })
      .catch(() => caches.match('./index.html')));
    return;
  }
  e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request)));
});
