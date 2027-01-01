import { useSyncExternalStore } from "react";
import { createListeners, getJson, postJson } from "./api.ts";
import { native } from "./native.ts";

/**
 * Notifications du serveur sur cet appareil. `unsupported` : navigateur incapable (ou `npm run dev`, sans service worker), ou
 * application, qui prévient elle-même, mais seulement d'un trajet suivi (tracking.ts) ;
 * `install` : iPhone, seulement depuis l'écran d'accueil ; `denied` : refusées dans les réglages du navigateur.
 */
export type PushState = "unsupported" | "install" | "denied" | "off" | "on";

export const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1); // iPad, qui se dit Mac
const supported = !native && import.meta.env.PROD && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

// undefined : pas encore su.
let state: PushState | undefined = supported
  ? undefined
  : isIos && !native && !matchMedia("(display-mode: standalone)").matches ? "install" : "unsupported";
const { notify, subscribe } = createListeners();
export const useNotifications = () => useSyncExternalStore(subscribe, () => state);

/** Abonnement actuel du navigateur, même si l'autorisation a été retirée depuis ; met `state` à jour. */
async function look(): Promise<PushSubscription | null> {
  if (!supported) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription() ?? null;
  const { permission } = Notification;
  state = permission === "denied" ? "denied" : subscription && permission === "granted" ? "on" : "off";
  notify();
  return subscription;
}

const within = <T>(job: Promise<T>, ms: number) =>
  Promise.race([job, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("délai dépassé")), ms))]);

// Une opération à la fois. Délai : `ready` et `subscribe` du navigateur peuvent ne jamais répondre, et bloqueraient les suivantes.
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const p = queue.then(() => within(job(), 60_000));
  queue = p.catch(() => {});
  return p;
}

const keyOf = ({ options }: PushSubscription) =>
  options.applicationServerKey &&
  btoa(String.fromCharCode(...new Uint8Array(options.applicationServerKey)))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** Abonne le navigateur s'il ne l'est pas, ou plus avec la clé du serveur, et l'enregistre au serveur. */
async function connect(): Promise<string> {
  const registration = await navigator.serviceWorker.ready;
  const { key } = await getJson<{ key: string }>("/api/push/key");
  let subscription = await registration.pushManager.getSubscription();
  let previous: string | undefined;
  const used = subscription && keyOf(subscription);
  if (subscription && used && used !== key) {
    // `subscribe` redemanderait l'autorisation, hors d'un clic. L'ancien abonnement ne reçoit plus rien.
    if (Notification.permission !== "granted") throw new Error("autorisation retirée");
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

/** Rattache l'appareil, s'il est abonné, au compte connecté, ou l'en détache. Au démarrage et quand le compte change. */
export const syncDevice = () =>
  enqueue(async () => {
    if (await look()) await connect();
  }).catch(() => {}); // sans réseau : au prochain démarrage

/**
 * Adresse de l'appareil s'il est abonné, même si l'autorisation a été retirée depuis. Ne demande rien et répond en 2 s au plus,
 * sans attendre les opérations en cours. À ne mettre que dans le corps d'une requête : elle est secrète.
 */
export const deviceEndpoint = () => within(look(), 2000).then((s) => s?.endpoint).catch(() => undefined);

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
      return await connect();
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
