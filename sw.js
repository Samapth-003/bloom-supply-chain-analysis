/* Lets the page open without a connection. It always prefers the network, and never stores service answers. */
const CACHE = "bloom-supply-chain-analysis-2.0.2";
const FILES = ["./","bloom.json","app.webmanifest","icon.svg","icon-192.png","shared/bloom-core.js","shared/bloom-ui.css","shared/bloom-ui.js","src/import.js","src/index.js","src/kit.js","src/page.css","src/page.js","src/sample.json"];
self.addEventListener("install", (event) => event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting())));
// Every Bloom function on one address shares the cache list, so only this function's old versions are removed.
self.addEventListener("activate", (event) => event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n.startsWith("bloom-supply-chain-analysis-") && n !== CACHE).map((n) => caches.delete(n)))).then(() => self.clients.claim())));
self.addEventListener("fetch", (event) => {
  const { request } = event, url = new URL(request.url), scope = new URL(self.registration.scope);
  if (request.method !== "GET" || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const path = url.pathname.slice(scope.pathname.length);
  if (path.startsWith("v2/") || path === "healthz") return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const fresh = await fetch(request, { signal: AbortSignal.timeout(8000) });
      if (fresh.ok && fresh.type === "basic") event.waitUntil(cache.put(request, fresh.clone()));
      return fresh;
    } catch (error) {
      const kept = await cache.match(request, { ignoreSearch: true });
      if (kept) return kept;
      throw error;
    }
  })());
});
