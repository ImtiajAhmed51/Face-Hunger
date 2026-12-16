/* global self, caches */
importScripts("/sw-manifest.js");

const PREFIX = "face-hunger-shell-";
const { id, assets } = self.FACE_HUNGER_SHELL;
const CACHE_NAME = PREFIX + id;

self.addEventListener("install", (event) => {
  // Activate only after the replacement shell is ready.
  event.waitUntil(caches.open(CACHE_NAME)
    .then(cache => cache.addAll(["/", ...assets]))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  // Keep the previous release available for already-open tabs with lazy imports.
  event.waitUntil(previousCaches().then(keys => Promise.all(keys.slice(0, -1).map(key => caches.delete(key))))
    .then(() => self.clients.claim()));
});

function previousCaches() {
  return caches.keys().then(keys => keys.filter(key => key !== CACHE_NAME && key.startsWith(PREFIX)));
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    // This generation's shell must keep referencing this generation's cached bundles.
    event.respondWith(caches.open(CACHE_NAME).then(async cache =>
      (await cache.match("/")) || fetch(request)
    ));
  } else if (assets.includes(url.pathname)) {
    event.respondWith(caches.open(CACHE_NAME).then(async cache =>
      // Precache and module requests can negotiate different encodings for the same build asset.
      (await cache.match(url.pathname, { ignoreVary: true })) || fetch(request)
    ));
  } else if (url.pathname.startsWith("/assets/")) {
    event.respondWith((async () => {
      const previous = (await previousCaches()).at(-1);
      if (previous) {
        const cache = await caches.open(previous);
        const cached = await cache.match(url.pathname, { ignoreVary: true });
        if (cached) return cached;
      }
      return fetch(request);
    })());
  }
});
