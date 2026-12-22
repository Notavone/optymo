// L'appli s'ouvre même sans réseau. Jamais /api ni les fonds de carte : de vieux horaires passeraient pour du direct.
// shortcut: les anciens /assets/ restent en cache après un build, augmenter le numéro pour les vider.
const CACHE = "optymouais-1";

async function savePage(response) {
  const cache = await caches.open(CACHE);
  const html = await response.clone().text();
  // Les fichiers de la page d'abord : une page gardée sans eux s'ouvrirait blanche.
  for (const [, url] of html.matchAll(/"(\/assets\/[^"]+)"/g)) {
    if (!(await cache.match(url))) await cache.add(url);
  }
  await cache.put("/", response);
}

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(fetch("/", { cache: "no-cache" }).then((r) => {
    if (!r.ok) throw new Error(`page : ${r.status}`);
    return savePage(r);
  }));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function page(e) {
  try {
    const response = await fetch(e.request, { signal: AbortSignal.timeout(4000) });
    if (response.ok) e.waitUntil(savePage(response.clone()).catch(() => {}));
    return response;
  } catch (error) {
    const saved = await caches.match("/");
    if (saved) return saved;
    throw error;
  }
}

async function asset(request) {
  const saved = await caches.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok) await (await caches.open(CACHE)).put(request, response.clone());
  return response;
}

self.addEventListener("fetch", (e) => {
  const { origin, pathname } = new URL(e.request.url);
  if (e.request.method !== "GET" || origin !== location.origin) return;
  if (e.request.mode === "navigate" && pathname === "/") e.respondWith(page(e));
  else if (pathname.startsWith("/assets/")) e.respondWith(asset(e.request));
});
