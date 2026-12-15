// 時空札伝 対戦 — service worker for external (PWA) hosting.
//
// Strategy:
//  - Page navigations: network first, falling back to the cached page
//    when offline, so a fresh deploy is picked up immediately.
//  - Static assets (icons, card art, videos, JS/CSS): cache first —
//    they are content-hashed by the build, so a cached copy can never
//    go stale under the same URL.
//  - The game's server API (./actions, POST) is NEVER intercepted:
//    collections, decks, coins and versus rooms always come from the
//    server, exactly as without this worker.
//
// Bump CACHE_VERSION whenever this file's strategy changes.
const CACHE_VERSION = "jikuzatsu-v1";
const CORE = ["./", "./index.html", "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png", "./icons/icon-maskable-512.png", "./icons/apple-touch-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => cache.addAll(CORE)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return; // actions API etc. pass through
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put("./index.html", copy));
          return res;
        })
        .catch(() => caches.match("./index.html")),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then(
      (hit) =>
        hit ??
        fetch(request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
          }
          return res;
        }),
    ),
  );
});
