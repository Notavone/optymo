import { assertEquals } from "@std/assert";
import type { Shape } from "./collector.ts";
import { type Db, openDb } from "./db.ts";
import { detectDisruptions, recordDisruption } from "./external.ts";
import { createLineAlerts } from "./lineAlerts.ts";

const MIN = 60_000, HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-22T10:00:00.000Z"); // 11 h à Paris
const iso = (t: number) => new Date(t).toISOString();
type Found = ReturnType<typeof detectDisruptions>;

const shape = (ligne: string): Shape => ({
  shape_id: `UN${ligne}`,
  ligne,
  path: [],
  stops: ["a", "b", "c", "d", "e"].map((code, i) => ({ code, along: i * 300 })),
  ends: ["A", "E"],
});
const SHAPES = new Map([["1", [shape("1")]], ["2", [shape("2")]]]);

/** Deux comptes avec un appareil : 1 suit les lignes 1 et 2, 2 suit la ligne 2. `started` : serveur déjà en route depuis longtemps. */
function base(started = true) {
  const db = openDb(":memory:");
  for (const c of ["a", "b", "c", "d", "e"]) {
    db.prepare("INSERT INTO stops VALUES (?, ?, 0, 0)").run(c, c.toUpperCase());
  }
  for (const l of ["1", "2"]) {
    db.prepare(
      "INSERT INTO lines (shape_id, ligne, path, updated_at) VALUES (?, ?, '[]', '')",
    ).run(`UN${l}`, l);
  }
  for (const [user, ligne] of [[1, "1"], [1, "2"], [2, "2"]]) {
    db.prepare("INSERT INTO favorites VALUES (?, 'lines', ?)").run(user, ligne);
  }
  for (const user of [1, 2]) {
    db.prepare(
      "INSERT INTO push_devices (endpoint, p256dh, auth, vapid_key, user_id, created_at) VALUES (?, '', '', '', ?, '')",
    ).run(`https://fcm.googleapis.com/${user}`, user);
  }
  if (started) {
    db.prepare("INSERT INTO line_alerts VALUES ('', ?)").run(
      iso(T0 - 48 * HOUR),
    );
  }
  return db;
}
/** Titres mis en file depuis le dernier appel, précédés du compte. */
const sent = (db: Db) => {
  const rows = db.prepare(
    "SELECT user_id, title FROM notifications ORDER BY user_id, id",
  ).all().map((n) => `${n.user_id} ${n.title}`);
  db.exec("DELETE FROM notifications");
  return rows;
};
const info = (
  db: Db,
  now: number,
  ref = "https://www.optymo.fr/?p=1",
  lignes = ["1"],
  label = "Travaux",
) => recordDisruption(db, "optymo", ref, { kind: "info", label, lignes }, now);

const off = (bus: string): Found => [
  { ref: "deviation|1", kind: "deviation", label: "", lignes: ["1"], bus },
];
const skip = (ligne = "1"): Found => [{
  ref: `skip|UN${ligne}|c`,
  kind: "arret_saute",
  label: "",
  lignes: [ligne],
  shape: `UN${ligne}`,
  stop: "c",
}];
const passage = (db: Db, bus: string, stop: string, t: number, course = "E") =>
  db.prepare("INSERT INTO arrivals VALUES (?, '1', ?, 'UN1', ?, ?)")
    .run(bus, course, stop, iso(t));
/** Le bus dessert `a`, sort du tracé à `t`, puis le rejoint à `d` 4 min après. Rend les titres envoyés. */
function detour(
  db: Db,
  tick: ReturnType<typeof createLineAlerts>,
  bus: string,
  t: number,
) {
  passage(db, bus, "a", t - 3 * MIN);
  tick(off(bus), t);
  passage(db, bus, "d", t + 4 * MIN);
  tick([], t + 6 * MIN);
  return sent(db);
}

Deno.test("alertes : un seul bus dévié, même plusieurs fois, n'alerte pas", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  assertEquals(detour(db, tick, "10", T0), []);
  assertEquals(detour(db, tick, "10", T0 + 30 * MIN), []);
});

Deno.test("alertes : deux bus déviés au même endroit alertent une fois", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  assertEquals(detour(db, tick, "10", T0), []);
  assertEquals(detour(db, tick, "11", T0 + 15 * MIN), [
    "1 Ligne 1 : déviation entre A et D",
  ]);
  assertEquals(detour(db, tick, "12", T0 + 30 * MIN), []);
  assertEquals(detour(db, tick, "13", T0 + 4 * HOUR), []); // scintille
  assertEquals(detour(db, tick, "14", T0 + 4 * HOUR + 15 * MIN), []);
  tick(skip(), T0 + 5 * HOUR); // l'un des arrêts déjà annoncés
  assertEquals(sent(db), []);
});

Deno.test("alertes : deux bus déviés à plus d'une heure, ou l'arrêt desservi entre-temps, n'alertent pas", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  detour(db, tick, "10", T0);
  assertEquals(detour(db, tick, "11", T0 + 70 * MIN), []);
  for (const s of ["b", "c"]) passage(db, "12", s, T0 + 80 * MIN);
  assertEquals(detour(db, tick, "13", T0 + 90 * MIN), []);
});

Deno.test("alertes : bus qui sortent du dépôt ou y rentrent, jamais déviés", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  for (const [i, bus] of ["10", "11", "12"].entries()) {
    const t = T0 + i * 10 * MIN;
    if (i) passage(db, bus, "b", t - 3 * MIN); // rentre : plus aucun arrêt
    tick(off(bus), t);
    if (!i) passage(db, bus, "a", t + 5 * MIN); // sort : aucun arrêt avant
    if (i === 2) passage(db, bus, "e", t + 5 * MIN, "A"); // autre course
    tick([], t + 6 * MIN);
  }
  assertEquals(sent(db), []);
});

Deno.test("alertes : arrêt sauté annoncé une fois, encore le lendemain matin, puis de nouveau après une vraie interruption", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  tick(skip(), T0);
  assertEquals(sent(db), ["1 Ligne 1 : arrêt C non desservi"]);
  tick([], T0 + 20 * MIN);
  tick(skip(), T0 + 40 * MIN);
  tick(skip(), T0 + 10 * HOUR); // 21 h
  tick(skip(), T0 + 20 * HOUR); // 7 h
  assertEquals(sent(db), []);
  tick(skip(), T0 + 48 * HOUR);
  assertEquals(sent(db), ["1 Ligne 1 : arrêt C non desservi"]);
});

Deno.test("alertes : info d'Optymo prolongée, scintillante ou republiée, une seule alerte", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  info(db, T0);
  assertEquals(tick([], T0), [{
    lignes: ["1"],
    title: "info trafic d'Optymo",
    body: "Travaux",
    link: "https://www.optymo.fr/?p=1",
  }]);
  assertEquals(sent(db), ["1 Ligne 1 : info trafic d'Optymo"]);
  info(db, T0 + 10 * MIN);
  tick([], T0 + 10 * MIN);
  info(db, T0 + 2 * HOUR); // nouvelle ligne de `disruptions`
  tick([], T0 + 2 * HOUR);
  info(db, T0 + 3 * HOUR, "https://www.optymo.fr/?p=2");
  tick([], T0 + 3 * HOUR);
  assertEquals(sent(db), []);
  info(db, T0 + 4 * HOUR, "https://www.optymo.fr/?p=3", ["1"], "Grève");
  tick([], T0 + 4 * HOUR);
  assertEquals(sent(db), ["1 Ligne 1 : info trafic d'Optymo"]);
});

Deno.test("alertes : une info sur deux lignes, une seule notification par compte", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  info(db, T0, undefined, ["2", "1", "9"]);
  tick([], T0);
  assertEquals(sent(db), [
    "1 Lignes 1 et 2 : info trafic d'Optymo",
    "2 Ligne 2 : info trafic d'Optymo",
  ]);
});

Deno.test("alertes : rien au premier démarrage, ni après un redémarrage pour ce qui était en cours", () => {
  const db = base(false);
  info(db, T0);
  createLineAlerts(db, SHAPES)(skip(), T0);
  assertEquals(sent(db), []);
  // Redémarrages : 5 min après, puis après 3 jours d'arrêt pour l'info d'Optymo.
  info(db, T0 + 3 * HOUR);
  createLineAlerts(db, SHAPES)(skip(), T0 + 3 * HOUR);
  info(db, T0 + 72 * HOUR);
  createLineAlerts(db, SHAPES)([], T0 + 72 * HOUR);
  assertEquals(sent(db), []);
  createLineAlerts(db, SHAPES)(skip("2"), T0 + 72 * HOUR); // nouvelle
  assertEquals(sent(db).length, 2);
});

Deno.test("alertes : rien entre 22 h et 6 h, envoi à 6 h si toujours en cours", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  const at = (h: string) => Date.parse(`2026-12-${h}:00.000Z`); // UTC : Paris moins une heure
  info(db, at("22T21:00"));
  tick([], at("22T21:00"));
  info(
    db,
    at("22T23:00"),
    "https://www.optymo.fr/?p=2",
    ["1"],
    "Résolue la nuit",
  );
  tick([], at("22T23:00"));
  info(db, at("23T04:58"));
  tick([], at("23T04:58"));
  assertEquals(sent(db), []);
  tick([], at("23T05:00"));
  assertEquals(
    db.prepare("SELECT body, expires_at FROM notifications").all().map((n) =>
      `${n.body} ${n.expires_at}`
    ),
    ["Travaux 2026-12-23T17:00:00.000Z"],
  );
  sent(db);
  info(db, at("23T20:50"), "https://www.optymo.fr/?p=3", ["1"], "Le soir");
  tick([], at("23T20:50"));
  assertEquals(
    db.prepare("SELECT expires_at FROM notifications").get()!.expires_at,
    "2026-12-23T21:00:00.000Z", // 22 h
  );
});

Deno.test("alertes : ligne sans bus, si cela dure, sur assez de courses, et que le réseau est vu", () => {
  const run = (minutes: number, trips: string[], autre: boolean) => {
    const db = base(), tick = createLineAlerts(db, SHAPES);
    for (let m = 0; m <= minutes; m += 2) {
      const now = T0 + m * MIN;
      if (autre) {
        db.prepare(
          "INSERT INTO positions VALUES ('20', '2', 'E', ?, 0, 0, '', ?)",
        ).run(iso(now), iso(now));
      }
      tick([{
        ref: "noservice|1",
        kind: "sans_bus",
        label: "",
        lignes: ["1"],
        trips,
      }], now);
    }
    return sent(db);
  };
  const four = ["t1", "t2", "t3", "t4"];
  assertEquals(run(40, four, true), ["1 Ligne 1 : aucun bus en circulation"]);
  assertEquals(run(18, four, true), []);
  assertEquals(run(40, ["t1", "t2"], true), []);
  assertEquals(run(40, four, false), []); // panne du flux ?
});
