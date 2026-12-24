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
    // Serveur arrêté derrière Traefik : une page d'erreur arrive quand même.
    return response.ok ? response : await caches.match("/") ?? response;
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

// Notifications (server/notifications.ts). Toujours en afficher une, même illisible : Safari désabonne un site qui reçoit sans rien montrer.
async function show(data) {
  let m = {};
  try {
    m = data?.json() ?? {};
  } catch {
    // Contenu illisible : texte par défaut.
  }
  const { key, title = "Optymouais", body = "Ouvrez l'application pour voir cette alerte.", url, tag = "optymouais" } = m;
  // Même étiquette, autre alerte : elle remplace l'ancienne et sonne. La même reçue deux fois reste silencieuse.
  const shown = await self.registration.getNotifications({ tag }).catch(() => []);
  await self.registration.showNotification(title, {
    body,
    tag,
    renotify: !shown.some((n) => n.data?.key === key),
    icon: "/icon-192.png",
    data: { key, url },
  });
}
self.addEventListener("push", (e) => e.waitUntil(show(e.data)));

async function openPage(url) {
  const page = URL.canParse(url, location.origin) ? new URL(url, location.origin) : null;
  const target = page?.origin === location.origin ? page.href : "/";
  // Ouverte en dernier d'abord.
  const [open] = await self.clients.matchAll({ type: "window" });
  try {
    if (open) return await (await open.focus()).navigate(target);
  } catch {
    // Fenêtre fermée entre-temps : une nouvelle.
  }
  await self.clients.openWindow(target);
}
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(openPage(e.notification.data?.url ?? "/"));
});

// Le navigateur a changé l'adresse de l'appareil (Firefox surtout) ; ailleurs, le site s'en aperçoit à l'ouverture.
async function resubscribe(old) {
  const { key } = await (await fetch("/api/push/key")).json();
  const subscription = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await fetch("/api/push/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...subscription.toJSON(), previous: old?.endpoint }),
  });
}
self.addEventListener("pushsubscriptionchange", (e) => e.waitUntil(resubscribe(e.oldSubscription)));
