import { assert, assertEquals, assertThrows } from "@std/assert";
import { createECDH, randomBytes } from "node:crypto";
import webpush from "web-push";
import { type Db, openDb } from "./db.ts";
import {
  createPump,
  detachDevice,
  deviceOf,
  loadVapid,
  type Message,
  notify,
  parseSubscription,
  pruneNotifications,
  removeDevice,
  saveDevice,
  serviceOf,
  type Subscription,
} from "./notifications.ts";

const VAPID = webpush.generateVAPIDKeys();
const T0 = Date.parse("2026-12-24T08:00:00.000Z");
const MIN = 60_000;

const subscription = (
  name: string,
  host = "fcm.googleapis.com",
): Subscription => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint: `https://${host}/${name}`,
    keys: {
      p256dh: ecdh.getPublicKey("base64url"),
      auth: randomBytes(16).toString("base64url"),
    },
  };
};
/** Abonne un appareil et rend son id. */
function device(
  db: Db,
  name: string,
  userId: number | null = null,
  host?: string,
  key = VAPID.publicKey,
) {
  const s = subscription(name, host);
  saveDevice(db, key, s, userId, undefined, T0);
  return deviceOf(db, s)!.id;
}
const message = (key: string, expiresAt = T0 + 10 * MIN): Message => ({
  key,
  title: "Partez maintenant",
  body: "Ligne 1 dans 4 min",
  url: "#/carte",
  tag: "depart",
  expiresAt,
  urgency: "high",
});

/** Faux services d'envoi : `answer` par nom d'appareil, 201 sinon. `at` : l'heure, réglable. */
function bench(db: Db) {
  const calls: { name: string; init: RequestInit }[] = [];
  const b = {
    at: T0,
    calls,
    answer: {} as Record<string, () => Response | Promise<Response>>,
    names: () => calls.splice(0).map((c) => c.name),
    pump: createPump(
      db,
      VAPID,
      "https://example.com",
      ((url: string, init: RequestInit) => {
        const name = new URL(url).pathname.slice(1);
        calls.push({ name, init });
        return Promise.resolve(
          b.answer[name]?.() ?? new Response(null, { status: 201 }),
        );
      }) as typeof fetch,
      (): number => b.at,
    ),
  };
  return b;
}
const rows = (db: Db) =>
  db.prepare(
    "SELECT key, attempts, next_try_at, sent_at FROM notifications ORDER BY id",
  ).all() as {
    key: string;
    attempts: number;
    next_try_at: string | null;
    sent_at: string | null;
  }[];

Deno.test("notifications : adresses acceptées, sosies refusés", () => {
  for (
    const ok of [
      "https://fcm.googleapis.com/fcm/send/abc:def",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://web.push.apple.com/abc",
      "https://api.push.apple.com/abc",
      "https://wns2-par02p.notify.windows.com/w/?token=a%2bb",
    ]
  ) assert(serviceOf(ok), ok);
  for (
    const bad of [
      "http://fcm.googleapis.com/a",
      "https://fcm.googleapis.com:8443/a",
      "https://a.fcm.googleapis.com/a",
      "https://fcm.googleapis.com.pirate.fr/a",
      "https://fcm.googleapis.com@pirate.fr/a",
      "https://pirate.fr\\@fcm.googleapis.com/a",
      "https://moi@fcm.googleapis.com/a",
      "https://pushapple.com/a",
      "https://faux-push.apple.com/a",
      "https://xnotify.windows.com/a",
      "https://pirate.fr/?https://fcm.googleapis.com/a",
      "https://localhost/a",
      `https://fcm.googleapis.com/${"a".repeat(2000)}`,
      "fcm.googleapis.com",
      "",
    ]
  ) assertEquals(serviceOf(bad), null, bad);
});

Deno.test("notifications : abonnement vérifié", () => {
  const s = subscription("a");
  assertEquals(
    parseSubscription({ ...s, expirationTime: null, autre: 1 }),
    s,
  );
  const { keys } = s;
  for (
    const bad of [
      null,
      "texte",
      {},
      { endpoint: s.endpoint },
      { ...s, endpoint: "https://pirate.fr/a" },
      { ...s, endpoint: { toString: 1 } },
      { ...s, keys: { ...keys, auth: keys.auth.slice(1) } },
      { ...s, keys: { ...keys, p256dh: keys.p256dh + "A" } },
      { ...s, keys: { ...keys, p256dh: "B" + "x".repeat(86) } }, // hors de la courbe
    ]
  ) assertEquals(parseSubscription(bad), null);
});

Deno.test("notifications : une clé n'est envoyée qu'une fois par appareil", async () => {
  const db = openDb(":memory:"), b = bench(db);
  device(db, "a", 1);
  device(db, "b", 1);
  device(db, "c", 2);
  assertEquals(notify(db, { user: 1 }, message("k"), T0), 2);
  assertEquals(notify(db, { user: 1 }, message("k"), T0), 0);
  // Deux passages en même temps : pas de double envoi non plus.
  await Promise.all([b.pump(), b.pump()]);
  assertEquals(b.names(), ["a", "b"]);
  assertEquals(notify(db, { user: 1 }, message("k"), T0), 0); // même envoyée
  await b.pump();
  assertEquals(b.names(), []);
  assertEquals(notify(db, { user: 1 }, message("k2"), T0), 2);
  assertEquals(notify(db, { device: 999 }, message("k"), T0), 0);
});

Deno.test("notifications : téléphone partagé, chaque compte reçoit la même clé", async () => {
  const db = openDb(":memory:"), b = bench(db);
  const s = subscription("a");
  const signIn = (userId: number) => saveDevice(db, VAPID.publicKey, s, userId);
  signIn(1);
  const { id } = deviceOf(db, s)!;
  assertEquals(notify(db, { user: 1 }, message("envoyee"), T0), 1);
  await b.pump();
  assertEquals(b.names().length, 1);
  assertEquals(notify(db, { user: 1 }, message("en file"), T0), 1);
  signIn(2);
  for (const key of ["envoyee", "en file"]) {
    assertEquals(notify(db, { user: 2 }, message(key), T0), 1);
    assertEquals(notify(db, { device: id }, message(key), T0), 1);
    assertEquals(notify(db, { user: 2 }, message(key), T0), 0);
    assertEquals(notify(db, { device: id }, message(key), T0), 0);
  }
  await b.pump();
  assertEquals(b.names().length, 4); // sans celle du compte 1, encore en file
});

Deno.test("notifications : requête chiffrée, durée de vie jusqu'à l'expiration, sans redirection", async () => {
  const db = openDb(":memory:"), b = bench(db);
  const id = device(db, "a");
  notify(db, { device: id }, message("k", T0 + 10 * MIN), T0);
  b.at = T0 + 4 * MIN;
  await b.pump();
  const { init } = b.calls[0];
  const headers = new Headers(init.headers);
  assertEquals(headers.get("ttl"), "360");
  assertEquals(headers.get("urgency"), "high");
  assert(headers.get("authorization")!.endsWith(`k=${VAPID.publicKey}`));
  assertEquals(init.redirect, "manual");
  assert(init.signal);
  assert(!new TextDecoder().decode(init.body as Uint8Array).includes("Ligne"));
  assertEquals(rows(db)[0].sent_at, new Date(b.at).toISOString());
});

Deno.test("notifications : jamais envoyée après expiration, oubliée 7 jours plus tard", async () => {
  const db = openDb(":memory:"), b = bench(db);
  const id = device(db, "a");
  notify(db, { device: id }, message("k", T0 + MIN), T0);
  b.at = T0 + MIN;
  await b.pump();
  assertEquals(b.names(), []);
  pruneNotifications(db, T0 + MIN + 7 * 24 * 60 * MIN);
  assertEquals(rows(db).length, 1);
  pruneNotifications(db, T0 + 2 * MIN + 7 * 24 * 60 * MIN);
  assertEquals(rows(db).length, 0);
});

Deno.test("notifications : nouveaux essais espacés, Retry-After respecté, abandon à l'expiration", async () => {
  const db = openDb(":memory:"), b = bench(db);
  const id = device(db, "a");
  notify(db, { device: id }, message("k", T0 + 5 * MIN), T0);
  b.answer.a = () => Promise.reject(new TypeError("réseau"));
  const triesAt = async (ms: number) => {
    b.at = T0 + ms;
    await b.pump();
    return b.names().length;
  };
  assertEquals(await triesAt(0), 1);
  assertEquals(await triesAt(4_999), 0);
  b.answer.a = () => new Response(null, { status: 503 });
  assertEquals(await triesAt(5_000), 1);
  assertEquals(await triesAt(14_999), 0);
  b.answer.a = () =>
    new Response(null, { status: 429, headers: { "retry-after": "60" } });
  assertEquals(await triesAt(15_000), 1);
  assertEquals(await triesAt(74_999), 0);
  // Même attente, sous forme de date.
  b.answer.a = () =>
    new Response(null, {
      status: 429,
      headers: { "retry-after": new Date(T0 + 200_000).toUTCString() },
    });
  assertEquals(await triesAt(75_000), 1);
  assertEquals(await triesAt(199_999), 0);
  b.answer.a = () =>
    new Response(null, { status: 503, headers: { "retry-after": "3600" } });
  assertEquals(await triesAt(200_000), 1);
  assertEquals(rows(db)[0], {
    key: "k",
    attempts: 5,
    next_try_at: null, // l'attente demandée dépasse l'expiration
    sent_at: null,
  });
});

Deno.test("notifications : pannes jusqu'au bout, un dernier essai juste avant l'expiration", async () => {
  const db = openDb(":memory:"), b = bench(db);
  const run = async (name: string, minutes: number, answer: () => Response) => {
    b.at = T0;
    b.answer[name] = answer;
    const expires = T0 + minutes * MIN;
    notify(db, { device: device(db, name) }, message("k", expires), T0);
    const tries: number[] = [];
    for (; b.at < expires + MIN; b.at += 1000) {
      await b.pump();
      if (b.names().length) tries.push((b.at - T0) / 1000);
    }
    assertEquals(rows(db).at(-1)!.next_try_at, null);
    return tries;
  };
  const down = (retryAfter?: string) => () =>
    new Response(null, {
      status: 503,
      headers: retryAfter ? { "retry-after": retryAfter } : {},
    });
  assertEquals(await run("a", 10, down()), [0, 5, 15, 35, 75, 155, 315, 585]);
  // Attente demandée : respectée même si elle tombe après l'heure du dernier essai, abandon si elle dépasse l'expiration.
  assertEquals(await run("b", 1, down("50")), [0, 50]);
  assertEquals(await run("c", 1, down("60")), [0]);
  // Expiration très proche : pas de boucle.
  assertEquals(await run("d", 0.2, down()), [0, 5]);
  assertEquals(await run("e", 0.05, down()), [0]);
});

Deno.test("notifications : appareil désabonné supprimé, autre refus sans nouvel essai", async () => {
  const db = openDb(":memory:"), b = bench(db);
  device(db, "gone", 1);
  device(db, "missing", 1);
  device(db, "refused", 1);
  device(db, "moved", 1);
  notify(db, { user: 1 }, message("k"), T0);
  b.answer.gone = () => new Response(null, { status: 410 });
  b.answer.missing = () => new Response(null, { status: 404 });
  b.answer.refused = () => new Response("non", { status: 403 });
  b.answer.moved = () =>
    new Response(null, {
      status: 302,
      headers: { location: "http://10.0.0.1/" },
    });
  const logged: string[] = [], error = console.error;
  console.error = (...a) => logged.push(a.join(" "));
  try {
    await b.pump();
  } finally {
    console.error = error;
  }
  assertEquals(b.names().length, 4);
  assertEquals(logged.length, 2);
  assert(!logged.join().includes("https://")); // l'adresse d'un appareil est secrète
  const left = db.prepare("SELECT endpoint FROM push_devices ORDER BY id")
    .all();
  assertEquals(left.map((d) => String(d.endpoint).split("/").pop()), [
    "refused",
    "moved",
  ]);
  assertEquals(rows(db).length, 2);
  b.at = T0 + 9 * MIN;
  await b.pump();
  assertEquals(b.names(), []);
});

Deno.test("notifications : un service bloqué ne retarde pas les autres", async () => {
  const db = openDb(":memory:"), b = bench(db);
  const { promise, resolve } = Promise.withResolvers<void>();
  for (let i = 0; i < 30; i++) {
    const id = device(
      db,
      `lent${i}`,
      null,
      "updates.push.services.mozilla.com",
    );
    notify(db, { device: id }, message("k"), T0);
    b.answer[`lent${i}`] = () =>
      promise.then(() => new Response(null, { status: 201 }));
  }
  notify(db, { device: device(db, "a") }, message("k"), T0);
  const stuck = b.pump();
  const first = b.names();
  assertEquals(first.length, 21); // 20 à la fois chez le service bloqué
  assert(first.includes("a"));
  notify(db, { device: device(db, "b") }, message("k"), T0);
  await b.pump();
  assertEquals(b.names(), ["b"]);
  resolve();
  await stuck;
  await b.pump();
  assertEquals(b.names().length, 10);
  assert(rows(db).every((n) => n.sent_at));
});

Deno.test("notifications : appareils d'un autre serveur jamais contactés", async () => {
  const db = openDb(":memory:"), b = bench(db);
  const other = webpush.generateVAPIDKeys().publicKey;
  const id = device(db, "prod", 1, undefined, other);
  device(db, "ici", 1);
  notify(db, { user: 1 }, message("k"), T0);
  notify(db, { device: id }, message("k2"), T0);
  await b.pump();
  assertEquals(b.names(), ["ici"]);
});

Deno.test("notifications : déconnexion, l'appareil ne reçoit plus les alertes du compte", async () => {
  const db = openDb(":memory:"), b = bench(db);
  const s = subscription("a");
  saveDevice(db, VAPID.publicKey, s, 1, undefined, T0);
  const { id } = deviceOf(db, s)!;
  notify(db, { user: 1 }, message("compte"), T0); // en file avant la déconnexion
  notify(db, { device: id }, message("appareil"), T0);
  detachDevice(db, { endpoint: s.endpoint });
  detachDevice(db, undefined); // ancienne page du site : sans corps
  assertEquals(deviceOf(db, s), { id, user_id: null });
  assertEquals(notify(db, { user: 1 }, message("compte2"), T0), 0);
  await b.pump();
  assertEquals(b.names(), ["a"]);
  assertEquals(rows(db).filter((n) => n.sent_at).map((n) => n.key), [
    "appareil",
  ]);
  // Un autre compte sur le même appareil n'hérite pas non plus de la file.
  saveDevice(db, VAPID.publicKey, s, 2);
  await b.pump();
  assertEquals(b.names(), []);
});

Deno.test("notifications : adresse changée par le navigateur, même appareil", async () => {
  const db = openDb(":memory:"), b = bench(db);
  const old = subscription("ancien"), next = subscription("nouveau");
  saveDevice(db, VAPID.publicKey, old, 1);
  const { id } = deviceOf(db, old)!;
  notify(db, { device: id }, message("k"), T0);
  saveDevice(db, VAPID.publicKey, next, 1, old.endpoint);
  saveDevice(db, VAPID.publicKey, next, 1, old.endpoint); // répété : sans effet
  assertEquals(deviceOf(db, old), null);
  assertEquals(deviceOf(db, next), { id, user_id: 1 });
  await b.pump();
  assertEquals(b.names(), ["nouveau"]);
  removeDevice(db, next);
  assertEquals(rows(db), []);
  // Un id supprimé ne resservira pas : une alerte liée à lui irait à quelqu'un d'autre.
  assert(device(db, "autre") > id);
});

Deno.test("notifications : 10 appareils par compte, le dernier venu gardé", () => {
  const db = openDb(":memory:");
  const s = subscription("premier");
  saveDevice(db, VAPID.publicKey, s, 1, undefined, T0 - MIN);
  for (let i = 0; i < 10; i++) device(db, `d${i}`, 1);
  const linked = () =>
    db.prepare("SELECT COUNT(*) AS n FROM push_devices WHERE user_id = 1")
      .get()!.n;
  assertEquals(linked(), 10);
  assertEquals(deviceOf(db, s)!.user_id, null);
  saveDevice(db, VAPID.publicKey, s, 1);
  assertEquals(linked(), 10);
  assertEquals(deviceOf(db, s)!.user_id, 1);
});

Deno.test("notifications : clés et file gardées après un redémarrage", async () => {
  Deno.mkdirSync("data", { recursive: true });
  const base = `data/notifications-test-${crypto.randomUUID()}`;
  const keys = `${base}.json`;
  try {
    const vapid = loadVapid(keys);
    assertEquals(loadVapid(keys), vapid);
    let db = openDb(`${base}.db`);
    const s = subscription("a");
    saveDevice(db, VAPID.publicKey, s, null);
    notify(db, { device: deviceOf(db, s)!.id }, message("k"), T0);
    db.close();
    db = openDb(`${base}.db`);
    const b = bench(db);
    await b.pump();
    await b.pump();
    assertEquals(b.names(), ["a"]);
    db.close();

    // Fichier abîmé, ou clés qui ne vont pas ensemble : une erreur sans la clé, et le fichier reste tel quel.
    const { privateKey } = vapid;
    for (
      const bad of [
        "",
        privateKey,
        JSON.stringify({ publicKey: VAPID.publicKey, privateKey }),
      ]
    ) {
      Deno.writeTextFileSync(keys, bad);
      const e = assertThrows(() => loadVapid(keys), Error, "illisible");
      assert(!e.message.includes(privateKey.slice(0, 8)));
      assertEquals(Deno.readTextFileSync(keys), bad);
    }
  } finally {
    for (const f of [keys, `${base}.db`, `${base}.db-wal`, `${base}.db-shm`]) {
      try {
        Deno.removeSync(f);
      } catch { /* absent */ }
    }
  }
});
