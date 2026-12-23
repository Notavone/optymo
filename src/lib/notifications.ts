import { useSyncExternalStore } from "react";
import { getJson, postJson } from "./api.ts";

/**
 * Notifications sur cet appareil. `unsupported` : navigateur incapable (ou `npm run dev`, sans service worker) ;
 * `install` : iPhone, seulement depuis l'écran d'accueil ; `denied` : refusées dans les réglages du navigateur.
 */
export type PushState = "unsupported" | "install" | "denied" | "off" | "on";

export const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1); // iPad, qui se dit Mac
const supported = import.meta.env.PROD && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

// undefined : pas encore su.
let state: PushState | undefined = supported
  ? undefined
  : isIos && !matchMedia("(display-mode: standalone)").matches ? "install" : "unsupported";
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
export const useNotifications = () => useSyncExternalStore(subscribe, () => state);

/** Abonnement actuel du navigateur ; met `state` à jour. */
async function look(): Promise<PushSubscription | null> {
  if (!supported) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  const granted = Notification.permission === "granted";
  const subscription = granted ? await registration?.pushManager.getSubscription() ?? null : null;
  state = Notification.permission === "denied" ? "denied" : subscription ? "on" : "off";
  listeners.forEach((l) => l());
  return subscription;
}

// Une opération à la fois : une synchronisation en cours rattacherait l'appareil à un compte qu'on vient de quitter.
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const p = queue.then(job);
  queue = p.catch(() => {});
  return p;
}

const keyOf = ({ options }: PushSubscription) =>
  options.applicationServerKey &&
  btoa(String.fromCharCode(...new Uint8Array(options.applicationServerKey)))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** Abonne le navigateur s'il ne l'est pas, ou plus avec la clé du serveur, et l'enregistre au serveur. */
async function connect(registration: ServiceWorkerRegistration): Promise<string> {
  const { key } = await getJson<{ key: string }>("/api/push/key");
  let subscription = await registration.pushManager.getSubscription();
  let previous: string | undefined;
  const used = subscription && keyOf(subscription);
  if (subscription && used && used !== key) {
    previous = subscription.endpoint;
    await subscription.unsubscribe();
    subscription = null;
  }
  const fresh = !subscription && !previous;
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  try {
    await postJson("/api/push/subscribe", { ...subscription.toJSON(), previous });
  } catch (e) {
    if (fresh) await subscription.unsubscribe(); // sinon le site les dirait activées, sans que le serveur le sache
    throw e;
  }
  return subscription.endpoint;
}

/** Rattache l'appareil, s'il est abonné, au compte connecté, ou l'en détache. Au démarrage et après une connexion. */
export const syncDevice = () =>
  enqueue(async () => {
    if (await look()) await connect(await navigator.serviceWorker.ready);
  }).catch(() => {}); // sans réseau : au prochain démarrage

/** Adresse de l'appareil s'il est abonné, sans rien demander. À ne mettre que dans le corps d'une requête : elle est secrète. */
export const deviceEndpoint = () =>
  enqueue(async () => (await look())?.endpoint).catch(() => undefined);

/**
 * Active les notifications si besoin et rend l'adresse de l'appareil, connue du serveur ; null si elles ne peuvent pas l'être
 * (`useNotifications` dit pourquoi). À appeler directement dans un clic, avant tout `await` : elle demande l'autorisation, et
 * Safari l'ignore sinon. Lève une erreur si le serveur ou le service d'envoi ne répond pas.
 */
export async function ensureDevice(): Promise<string | null> {
  if (!supported) return null;
  if (await Notification.requestPermission() !== "granted") {
    await look();
    return null;
  }
  return enqueue(async () => {
    try {
      await navigator.serviceWorker.register("/sw.js");
      return await connect(await Promise.race([
        navigator.serviceWorker.ready, // n'aboutit jamais si l'installation échoue
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("service worker absent")), 15_000)),
      ]));
    } finally {
      await look();
    }
  });
}

/** Désabonne ce navigateur ; le serveur l'oublie, tout de suite ou à son prochain envoi. */
export const disableDevice = () =>
  enqueue(async () => {
    const subscription = await look();
    if (!subscription) return;
    const { endpoint } = subscription;
    await subscription.unsubscribe();
    await look();
    await postJson("/api/push/unsubscribe", { endpoint }).catch(() => {});
  });

/** Envoie une notification d'essai à cet appareil. */
export async function testDevice() {
  const endpoint = await ensureDevice();
  if (endpoint) await postJson("/api/push/test", { endpoint });
}

if (supported) {
  syncDevice();
  // Autorisation changée dans les réglages du navigateur.
  addEventListener("focus", () => { look(); });
}
