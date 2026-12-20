// Офлайн-кэш файлов приложения. Модели кэширует сама библиотека (Cache Storage "transformers-cache").
const V = 'rjt-v2';
const LIB_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';
const CORE = ['./', './index.html', './style.css', './app.js', './worker.js', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './lib/jsQR.js', './lib/qrcode.mjs',
  './lib/ort-wasm-simd-threaded.asyncify.mjs', './lib/ort-wasm-simd-threaded.asyncify.wasm'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(V).then(c => c.addAll([...CORE, LIB_CDN])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('rjt-') && k !== V).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  const isLib = u.href.startsWith('https://cdn.jsdelivr.net/npm/@huggingface/transformers@');
  if (e.request.method !== 'GET' || (u.origin !== location.origin && !isLib)) return; // модели с huggingface не трогаем
  e.respondWith((async () => {
    const c = await caches.open(V);
    const hit = await c.match(e.request, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const r = await fetch(e.request);
      if (r.ok) c.put(e.request, r.clone());
      return r;
    } catch (err) {
      if (e.request.mode === 'navigate') return (await c.match('./index.html')) || Response.error();
      throw err;
    }
  })());
});
