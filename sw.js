// Офлайн-кэш файлов приложения. Модели кэширует сама библиотека (Cache Storage "transformers-cache").
const V = 'rjt-v4';
const LIB_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';
const CORE = ['./', './index.html', './style.css', './app.js', './worker.js', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './lib/jsQR.js', './lib/qrcode.mjs',
  './lib/ort-wasm-simd-threaded.mjs', './lib/ort-wasm-simd-threaded.wasm'];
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
    const big = /\.(wasm|mjs)$/.test(u.pathname) || isLib;
    if (big) { // крупные неизменные файлы — сначала из кэша
      const hit = await c.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      const r = await fetch(e.request); if (r.ok) c.put(e.request, r.clone()); return r;
    }
    // остальное — сначала из сети (чтобы обновления доходили), без сети — из кэша
    try {
      const r = await fetch(e.request);
      if (r.ok) c.put(e.request, r.clone());
      return r;
    } catch (err) {
      const hit = await c.match(e.request, { ignoreSearch: true }) || (e.request.mode === 'navigate' && await c.match('./index.html'));
      if (hit) return hit;
      throw err;
    }
  })());
});
