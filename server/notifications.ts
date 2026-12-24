import { createECDH } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import webpush from "web-push";
import type { Db } from "./db.ts";

// Notifications Web Push : `notify` met en file dans la base, `createPump` envoie. L'adresse d'un appareil (`endpoint`) est
// secrète, qui la connaît peut agir pour lui : ni journal, ni URL, ni réponse de l'API.

export type Vapid = { publicKey: string; privateKey: string };
/** Abonnement d'un navigateur, tel que le donne `PushSubscription.toJSON()`. */
export type Subscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};
export type Device = { id: number; user_id: number | null };
/** Un appareil, ou tous ceux d'un compte : ces alertes-là ne partent plus vers un appareil déconnecté du compte. */
export type Target = { device: number } | { user: number };
export type Message = {
  /** Une même clé n'est envoyée qu'une fois par appareil et compte visé (ou absence de compte). */
  key: string;
  title: string;
  body: string;
  /** Page du site ouverte au toucher. */
  url: `#/${string}`;
  /** Une notification remplace à l'écran celle de même étiquette. */
  tag: string;
  /** Heure (ms) après laquelle elle ne sert plus à rien. */
  expiresAt: number;
  /** `high` réveille un téléphone en veille : pour ce qui ne peut pas attendre. */
  urgency: "low" | "normal" | "high";
};

const iso = (t: number) => new Date(t).toISOString();

/** Clés du serveur, créées au premier démarrage. Les changer couperait tous les appareils : un fichier abîmé est une erreur. */
export function loadVapid(path = "data/vapid.json"): Vapid {
  if (!existsSync(path)) {
    writeFileSync(path, JSON.stringify(webpush.generateVAPIDKeys()), {
      mode: 0o600,
      flag: "wx", // jamais par-dessus un fichier existant
    });
  }
  try {
    const { publicKey, privateKey } = JSON.parse(readFileSync(path, "utf8"));
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(privateKey, "base64url");
    if (ecdh.getPublicKey("base64url") === publicKey) {
      return { publicKey, privateKey };
    }
  } catch {
    // Erreur d'origine non reprise : elle peut citer la clé.
  }
  throw new Error(
    `${path} illisible : à restaurer, ou à supprimer (les appareils devront alors rouvrir le site)`,
  );
}

// Seuls services acceptés : l'adresse vient du visiteur, et le serveur y envoie des requêtes. Avec un point : ses sous-domaines.
const SERVICES = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
];
/** Service d'envoi d'une adresse d'appareil, null si elle n'est pas acceptée. */
export function serviceOf(endpoint: string): string | null {
  const url = URL.parse(endpoint);
  // Écrite autrement que par un navigateur (identifiants, `\`...) : refusée.
  if (
    url?.protocol !== "https:" || url.port || url.username || url.password ||
    url.href !== endpoint || endpoint.length > 2000
  ) return null;
  return SERVICES.find((s) =>
    s[0] === "." ? url.hostname.endsWith(s) : url.hostname === s
  ) ?? null;
}

/** Abonnement reçu du navigateur, null s'il est invalide. */
export function parseSubscription(body: unknown): Subscription | null {
  const { endpoint, keys } = (body ?? {}) as Partial<Subscription>;
  const { p256dh, auth } = keys ?? {};
  if (
    typeof endpoint !== "string" || !serviceOf(endpoint) ||
    typeof p256dh !== "string" || !/^[\w-]{87}$/.test(p256dh) || // 65 octets
    typeof auth !== "string" || !/^[\w-]{22}$/.test(auth) // 16 octets
  ) return null;
  try {
    webpush.encrypt(p256dh, auth, "essai", "aes128gcm"); // refuse une clé hors de la courbe
  } catch {
    return null;
  }
  return { endpoint, keys: { p256dh, auth } };
}

/** L'appareil désigné par `endpoint` dans le corps d'une requête, null s'il est inconnu. */
export function deviceOf(db: Db, body: unknown): Device | null {
  const { endpoint } = (body ?? {}) as { endpoint?: unknown };
  if (typeof endpoint !== "string") return null;
  return (db.prepare(
    "SELECT id, user_id FROM push_devices WHERE endpoint = ?",
  ).get(endpoint) as Device | undefined) ?? null;
}

const MAX_DEVICES = 10; // par compte
/**
 * Enregistre un appareil ou le met à jour, lié au compte `userId` (null : à aucun). `previous` : son ancienne adresse, quand le
 * navigateur en a changé ; il garde alors son `id` et ses notifications en attente.
 */
export function saveDevice(
  db: Db,
  vapidKey: string,
  { endpoint, keys }: Subscription,
  userId: number | null,
  previous?: unknown,
  now = Date.now(),
) {
  if (typeof previous === "string" && !deviceOf(db, { endpoint })) {
    db.prepare("UPDATE push_devices SET endpoint = ? WHERE endpoint = ?")
      .run(endpoint, previous);
  }
  db.prepare(`
    INSERT INTO push_devices (endpoint, p256dh, auth, vapid_key, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (endpoint) DO UPDATE SET
      p256dh = excluded.p256dh, auth = excluded.auth, vapid_key = excluded.vapid_key, user_id = excluded.user_id`)
    .run(endpoint, keys.p256dh, keys.auth, vapidKey, userId, iso(now));
  // Au-delà de la limite, les moins récents sont détachés du compte.
  db.prepare(`
    UPDATE push_devices SET user_id = NULL WHERE user_id = ?1 AND id NOT IN (
      SELECT id FROM push_devices WHERE user_id = ?1
      ORDER BY endpoint = ?2 DESC, COALESCE(last_success, created_at) DESC LIMIT ${MAX_DEVICES})`)
    .run(userId, endpoint);
}

/** Déconnexion : l'appareil reste abonné, mais ne reçoit plus les alertes du compte. */
export function detachDevice(db: Db, body: unknown) {
  const device = deviceOf(db, body);
  if (device) {
    db.prepare("UPDATE push_devices SET user_id = NULL WHERE id = ?")
      .run(device.id);
  }
}

export function removeDevice(db: Db, body: unknown) {
  const device = deviceOf(db, body);
  if (!device) return;
  db.prepare("DELETE FROM notifications WHERE device_id = ?").run(device.id);
  db.prepare("DELETE FROM push_devices WHERE id = ?").run(device.id);
}

/**
 * Met une notification en file ; elle part dans la seconde, sans attendre ici. Rappeler avec la même `key` ne fait rien.
 * Rend le nombre d'appareils ajoutés à la file (0 : déjà fait, ou aucun appareil).
 */
export function notify(
  db: Db,
  target: Target,
  m: Message,
  now = Date.now(),
): number {
  const user = "user" in target ? target.user : null;
  const { changes } = db.prepare(`
    INSERT INTO notifications
      (device_id, user_id, key, title, body, url, tag, urgency, created_at, expires_at, next_try_at)
    SELECT id, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?8 FROM push_devices
    WHERE ${user === null ? "id" : "user_id"} = ?10
    ON CONFLICT DO NOTHING`)
    .run(
      user,
      m.key,
      m.title,
      m.body.slice(0, 1000), // les services refusent plus de 4 Ko en tout
      m.url,
      m.tag,
      m.urgency,
      iso(now),
      iso(m.expiresAt),
      "user" in target ? target.user : target.device,
    );
  return Number(changes);
}

type Due = {
  id: number;
  user_id: number | null;
  key: string;
  title: string;
  body: string;
  url: string;
  tag: string;
  urgency: Message["urgency"];
  expires_at: string;
  attempts: number;
  device_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
};

const TIMEOUT_MS = 10_000;
const MAX_TTL_S = 28 * 24 * 3600; // maximum des services
const MAX_SENDING = 20; // à la fois et par service : l'un en panne ne retarde pas les autres
const FIRST_RETRY_MS = 5_000, MAX_RETRY_MS = 10 * 60_000;
const LAST_TRY_MS = 15_000; // avant l'expiration : le temps d'une réponse, puis de l'affichage

/** Attente demandée par un service (secondes ou date), 0 sans demande lisible. */
const retryAfterMs = (header: string | null, now: number) => {
  if (!header) return 0;
  const ms = /^\d+$/.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - now;
  return ms > 0 ? ms : 0;
};

/**
 * Rend la fonction qui envoie ce qui est dû, à appeler chaque seconde ; sa promesse attend les envois qu'elle a lancés. Un envoi
 * en cours n'est jamais relancé. Un arrêt du serveur entre l'envoi et son enregistrement le fait refaire : `tag` remplace alors
 * la notification déjà affichée.
 */
export function createPump(
  db: Db,
  vapid: Vapid,
  subject: string,
  fetcher: typeof fetch = fetch,
  clock = Date.now,
) {
  // Un appareil d'un autre serveur (`vapid_key`, base de production copiée sur un PC) n'est jamais dérangé.
  const due = db.prepare(`
    SELECT n.*, d.endpoint, d.p256dh, d.auth
    FROM notifications n JOIN push_devices d ON d.id = n.device_id
    WHERE n.next_try_at <= ? AND n.expires_at > ? AND d.vapid_key = ?
      AND (n.user_id IS NULL OR n.user_id = d.user_id)
    ORDER BY n.next_try_at`);
  // Sans `next_try_at` : terminée, envoyée ou abandonnée.
  const tried = db.prepare(
    "UPDATE notifications SET attempts = attempts + 1, next_try_at = ?, sent_at = ? WHERE id = ?",
  );
  const success = db.prepare(
    "UPDATE push_devices SET last_success = ? WHERE id = ?",
  );
  const sending = new Map(SERVICES.map((s) => [s, new Set<number>()]));

  function requestOf(n: Due): RequestInit {
    const { headers, body } = webpush.generateRequestDetails(
      { endpoint: n.endpoint, keys: { p256dh: n.p256dh, auth: n.auth } },
      JSON.stringify({
        key: `${n.user_id ?? ""}|${n.key}`, // unique sur l'appareil, comme dans la base
        title: n.title,
        body: n.body,
        url: n.url,
        tag: n.tag,
      }),
      {
        vapidDetails: { subject, ...vapid },
        TTL: Math.min(
          MAX_TTL_S,
          Math.floor((Date.parse(n.expires_at) - clock()) / 1000),
        ),
        urgency: n.urgency,
      },
    );
    return {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    };
  }

  async function deliver(n: Due, service: string) {
    let request: RequestInit;
    try {
      request = requestOf(n);
    } catch (e) {
      tried.run(null, null, n.id);
      return console.error("notification impossible :", (e as Error).message);
    }
    let status = 0, wait = 0; // 0 : pas de réponse
    try {
      const res = await fetcher(n.endpoint, request);
      status = res.status;
      wait = retryAfterMs(res.headers.get("retry-after"), clock());
      await res.body?.cancel();
    } catch {
      // Panne ou délai dépassé. L'erreur, qui cite l'adresse de l'appareil, n'est pas journalisée.
    }
    const now = clock();
    if (status >= 200 && status < 300) {
      tried.run(null, iso(now), n.id);
      success.run(iso(now), n.device_id);
    } else if (status === 404 || status === 410) {
      removeDevice(db, n); // désabonné
    } else if (!status || status === 429 || status >= 500) {
      const backoff = Math.min(FIRST_RETRY_MS * 2 ** n.attempts, MAX_RETRY_MS);
      const expires = Date.parse(n.expires_at), last = expires - LAST_TRY_MS;
      let next = now + Math.max(backoff, wait);
      // Notre seule attente dépasse l'expiration : un dernier essai juste avant, pas plus (`now < last`).
      if (next >= expires && now < last) next = Math.max(last, now + wait);
      tried.run(next < expires ? iso(next) : null, null, n.id);
    } else {
      tried.run(null, null, n.id);
      console.error(`notification refusée par ${service} : ${status}`);
    }
  }

  return async () => {
    const now = iso(clock());
    const started: Promise<void>[] = [];
    for (const n of due.all(now, now, vapid.publicKey) as Due[]) {
      const service = serviceOf(n.endpoint) ?? "";
      const ids = sending.get(service);
      if (!ids || ids.size >= MAX_SENDING || ids.has(n.id)) continue;
      ids.add(n.id);
      started.push(deliver(n, service).finally(() => ids.delete(n.id)));
    }
    await Promise.all(started);
  };
}

const KEPT_MS = 7 * 24 * 3600_000;
/** Oublie les notifications expirées depuis 7 jours ; leur `key` pourrait resservir ensuite. */
export function pruneNotifications(db: Db, now = Date.now()) {
  db.prepare("DELETE FROM notifications WHERE expires_at < ?")
    .run(iso(now - KEPT_MS));
}

/** Envoie en continu ce que `notify` met en file, y compris avant un redémarrage. */
export function startNotifications(db: Db, vapid: Vapid, host?: string) {
  const pump = createPump(
    db,
    vapid,
    // Contact exigé par les services : le site, jamais une adresse e-mail.
    `https://${host || "example.com"}`,
  );
  setInterval(
    () => pump().catch((e) => console.error("notifications :", e.message)),
    1000,
  );
  const prune = () => {
    try {
      pruneNotifications(db);
    } catch (e) {
      console.error("notifications :", (e as Error).message);
    }
  };
  prune();
  setInterval(prune, 3600_000);
}
