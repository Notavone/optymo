import { assertEquals } from "@std/assert";
import type { Shape } from "./collector.ts";
import { type Db, openDb } from "./db.ts";
import { detectDisruptions } from "./external.ts";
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
/** Le flux d'Optymo lu à `at`, avec ces infos : [numéro, lignes, titre]. */
const feed = (at: number, ...infos: [number, string[], string?][]) => ({
  at,
  items: infos.map(([n, lignes, label = "Travaux"]) => ({
    ref: `https://www.optymo.fr/?p=${n}`,
    label,
    lignes,
  })),
});

const off = (bus: string): Found => [
  {
    ref: "deviation|1",
    kind: "deviation",
    label: "",
    lignes: ["1"],
    buses: [bus],
  },
];
const skip = (ligne = "1", buses = ["10", "11", "10"]): Found => [{
  ref: `skip|UN${ligne}|c`,
  kind: "arret_saute",
  label: "",
  lignes: [ligne],
  shape: `UN${ligne}`,
  stop: "c",
  buses,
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

Deno.test("alertes : un bus hors tracé une heure compte une fois, son second détour aussi", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  // Longue sortie du bus 10, vue à chaque tour, sans retour sur le tracé avant 28 min.
  passage(db, "10", "a", T0 - MIN);
  for (let m = 0; m <= 24; m += 2) tick(off("10"), T0 + m * MIN);
  passage(db, "10", "d", T0 + 27 * MIN);
  tick([], T0 + 28 * MIN);
  // Puis un autre détour, sur d'autres arrêts : c'est lui que le bus 11 confirme.
  passage(db, "10", "c", T0 + 30 * MIN);
  tick(off("10"), T0 + 32 * MIN);
  passage(db, "10", "e", T0 + 34 * MIN);
  passage(db, "11", "c", T0 + 36 * MIN);
  tick(off("11"), T0 + 38 * MIN);
  passage(db, "11", "e", T0 + 40 * MIN);
  tick([], T0 + 42 * MIN);
  assertEquals(sent(db), ["1 Ligne 1 : déviation entre C et E"]);
});

Deno.test("alertes : arrêt sauté annoncé une fois, malgré un long week-end sans détection, puis de nouveau après une vraie interruption", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  tick(skip(), T0);
  assertEquals(sent(db), ["1 Ligne 1 : arrêt C non desservi"]);
  tick([], T0 + 20 * MIN);
  tick(skip(), T0 + 40 * MIN);
  tick(skip(), T0 + 20 * HOUR); // 7 h
  tick(skip(), T0 + 92 * HOUR); // trois jours plus tard
  assertEquals(sent(db), []);
  tick(skip(), T0 + 192 * HOUR);
  assertEquals(sent(db), ["1 Ligne 1 : arrêt C non desservi"]);
});

Deno.test("alertes : arrêt sauté trois fois par le même bus, pas d'alerte avant un deuxième bus", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  const none = { since: 0, last: 0 };
  const round = (bus: string, t: number) => {
    passage(db, bus, "a", t);
    passage(db, bus, "c", t + 2 * MIN);
    const now = t + 5 * MIN;
    const found = detectDisruptions(
      db,
      SHAPES,
      null,
      { urb: none, sub: none },
      now,
    );
    tick(found, now);
    return [found.length, ...sent(db)];
  };
  assertEquals(round("10", T0), [0]);
  assertEquals(round("10", T0 + 20 * MIN), [0]);
  assertEquals(round("10", T0 + 40 * MIN), [1]); // vu, sans alerte
  assertEquals(round("11", T0 + 50 * MIN), [
    1,
    "1 Ligne 1 : arrêt B non desservi",
  ]);
});

Deno.test("alertes : info d'Optymo prolongée, scintillante ou republiée, une seule alerte", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  assertEquals(tick([], T0, feed(T0, [1, ["1"]])), [{
    lignes: ["1"],
    title: "info trafic d'Optymo",
    body: "Travaux",
    link: "https://www.optymo.fr/?p=1",
  }]);
  assertEquals(sent(db), ["1 Ligne 1 : info trafic d'Optymo"]);
  const read = (t: number, ...infos: Parameters<typeof feed>[1][]) => {
    tick([], t, feed(t, ...infos));
    return sent(db);
  };
  assertEquals(read(T0 + 10 * MIN, [1, ["1"]]), []);
  assertEquals(read(T0 + HOUR), []);
  assertEquals(read(T0 + 2 * HOUR, [1, ["1"]]), []);
  // L'ancien numéro a quitté le flux : republiée.
  assertEquals(read(T0 + 3 * HOUR, [2, ["1"]]), []);
  assertEquals(read(T0 + 4 * HOUR, [2, ["1"]], [3, ["1"], "Grève"]), [
    "1 Ligne 1 : info trafic d'Optymo",
  ]);
  // Flux plus lu depuis 26 min : on ne sait plus.
  assertEquals(tick([], T0 + 40 * MIN, feed(T0 + 14 * MIN, [1, ["1"]])), []);
});

Deno.test("alertes : deux infos d'Optymo au même titre, ensemble dans le flux, alertent chacune", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  tick([], T0, feed(T0, [1, ["1"]]));
  sent(db);
  const both = feed(T0 + HOUR, [2, ["1"]], [1, ["1"]]);
  tick([], T0 + HOUR, both);
  assertEquals(sent(db), ["1 Ligne 1 : info trafic d'Optymo"]);
  tick([], T0 + HOUR + 2 * MIN, both);
  tick([], T0 + 2 * HOUR, feed(T0 + 2 * HOUR, [2, ["1"]]));
  assertEquals(sent(db), []);
});

Deno.test("alertes : une ligne ajoutée à une info d'Optymo alerte ses seuls abonnés, une fois", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  tick([], T0, feed(T0, [1, ["1"]]));
  assertEquals(sent(db), ["1 Ligne 1 : info trafic d'Optymo"]);
  tick([], T0 + HOUR, feed(T0 + HOUR, [1, ["1", "2"]]));
  assertEquals(sent(db), [
    "1 Ligne 2 : info trafic d'Optymo",
    "2 Ligne 2 : info trafic d'Optymo",
  ]);
  tick([], T0 + 2 * HOUR, feed(T0 + 2 * HOUR, [1, ["1"]]));
  tick([], T0 + 3 * HOUR, feed(T0 + 3 * HOUR, [1, ["1", "2"]]));
  assertEquals(sent(db), []);
});

Deno.test("alertes : une info sur deux lignes, une seule notification par compte", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  tick([], T0, feed(T0, [1, ["2", "1", "9"]]));
  assertEquals(sent(db), [
    "1 Lignes 1 et 2 : info trafic d'Optymo",
    "2 Ligne 2 : info trafic d'Optymo",
  ]);
});

Deno.test("alertes : rien au premier démarrage, ni après un redémarrage pour ce qui était en cours", () => {
  const db = base(false);
  const start = (found: Found, t: number) =>
    createLineAlerts(db, SHAPES)(found, t, feed(t, [1, ["1"]]));
  start(skip(), T0);
  assertEquals(sent(db), []);
  // Redémarrages : 3 h après, puis après 3 jours d'arrêt.
  start(skip(), T0 + 3 * HOUR);
  start([], T0 + 72 * HOUR);
  assertEquals(sent(db), []);
  start(skip("2"), T0 + 72 * HOUR); // nouvelle
  assertEquals(sent(db).length, 2);
});

Deno.test("alertes : rien entre 22 h et 6 h, envoi à 6 h si toujours en cours", () => {
  const db = base(), tick = createLineAlerts(db, SHAPES);
  const at = (h: string) => Date.parse(`2026-12-${h}:00.000Z`); // UTC : Paris moins une heure
  const read = (h: string, ...infos: Parameters<typeof feed>[1][]) =>
    tick([], at(h), feed(at(h), ...infos));
  read("22T21:00", [1, ["1"]]);
  read("22T23:00", [1, ["1"]], [2, ["1"], "Résolue la nuit"]);
  read("23T04:58", [1, ["1"]]);
  assertEquals(sent(db), []);
  read("23T05:00", [1, ["1"]]);
  assertEquals(
    db.prepare("SELECT body, expires_at FROM notifications").all().map((n) =>
      `${n.body} ${n.expires_at}`
    ),
    ["Travaux 2026-12-23T17:00:00.000Z"],
  );
  sent(db);
  read("23T20:50", [3, ["1"], "Le soir"]);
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

Deno.test("alertes : flux figé, puis lignes qui reviennent une à une, personne n'est alerté", () => {
  const lignes = ["1", "2", "3", "4"], db = base();
  const tick = createLineAlerts(
    db,
    new Map(lignes.map((l) => [l, [shape(l)]])),
  );
  for (let m = 0; m <= 120; m += 2) {
    const now = T0 + m * MIN;
    // Plus rien pendant 60 min ; puis la ligne 4 revient, 10 min après la 3, 10 min après la 2, et la 1 encore après.
    const back = lignes.filter((l) => m >= 100 - 10 * Number(l));
    for (const l of back) {
      db.prepare("INSERT INTO positions VALUES (?, ?, 'E', ?, 0, 0, '', ?)")
        .run(l, l, iso(now), iso(now));
    }
    tick(
      lignes.filter((l) => !back.includes(l)).map((l) => ({
        ref: `noservice|${l}`,
        kind: "sans_bus",
        label: "",
        lignes: [l],
        trips: ["t1", "t2", "t3", "t4"],
      })),
      now,
    );
  }
  assertEquals(sent(db), []);
});
