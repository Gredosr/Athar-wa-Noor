const CACHE_NAME = "wainiyya-pwa-v11";
const KEEP = [CACHE_NAME, "wainiyya-surahs-v1"];
const PRECACHE_URLS = [
  "./", "./index.html", "./config.js", "./cloud.js", "./manifest.json",
  "./icon-192.png", "./icon-512.png", "./apple-touch-icon.png", "./favicon.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => !KEEP.includes(k)).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const store = (res) => {
    if (res && res.ok && res.type === "basic") {
      const copy = res.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
    }
    return res;
  };

  // الصفحة والشيفرة والإعدادات: من الشبكة أولًا حتى تصل التحديثات، ومن الكاش دون اتصال
  if (req.mode === "navigate" || /\.(html|js|json)$/.test(url.pathname)) {
    event.respondWith(
      fetch(req).then(store).catch(() =>
        caches.match(req, { ignoreSearch: true }).then((r) => r || (req.mode === "navigate" ? caches.match("./index.html") : Response.error()))
      )
    );
    return;
  }

  event.respondWith(caches.match(req).then((cached) => cached || fetch(req).then(store)));
});
