// Offline support: app shell cached; issue reads are network-first with a cached fallback,
// so issues you opened before can be read without a connection.
const SHELL = "sonic-shell-v1";
const DATA = "sonic-data-v1";
const SHELL_FILES = ["./", "index.html", "app.js", "app.css", "manifest.webmanifest", "icon-180.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => ![SHELL, DATA].includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;

  if (url.pathname.startsWith("/api/issues")) {
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(DATA).then((c) => c.put(e.request.url, copy));
          }
          return res;
        })
        .catch(async () => {
          const cached = await caches.match(e.request.url, { cacheName: DATA });
          if (!cached) throw new Error("offline");
          const headers = new Headers(cached.headers);
          headers.set("x-from-cache", "1");
          return new Response(await cached.blob(), { status: 200, headers });
        }),
    );
    return;
  }
  if (url.pathname.startsWith("/api/")) return;

  // Shell: network-first so deploys show up, cache as fallback.
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(SHELL).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match("index.html"))),
  );
});
