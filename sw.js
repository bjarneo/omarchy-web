// Replaces the old GitHub Pages service worker. When a browser checks the old worker
// for updates, it installs this one, which deletes Cache Storage and unregisters itself.
self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) await caches.delete(key);
    await self.registration.unregister();
  })());
});
