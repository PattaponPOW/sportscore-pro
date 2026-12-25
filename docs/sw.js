// SportScore Pro Service Worker — Stale-While-Revalidate App Shell
const CACHE_NAME = "sportscore-shell-v20261225d";
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css?v=20261225d",
  "./app.js?v=20261225d",
  "./js/utils.js?v=20261220c",
  "./js/pwa.js?v=20261214a",
  "./js/qr.js?v=20261214a",
  "./firebase-config.js",
  "./manifest.json",
  "./logo-96.jpg?v=20261205a",
  "./logo-180.png?v=20261205a"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // Only cache same-origin static assets; let Firebase/Google APIs pass straight through
  if (url.origin !== self.location.origin) return;

  // Navigation requests: Network-First with offline fallback to cached index.html
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put("./index.html", clone)).catch(() => {});
          return res;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }

  // Static assets: Stale-While-Revalidate
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, clone)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});
