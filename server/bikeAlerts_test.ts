import { assertEquals } from "@std/assert";
import {
  addBikeAlert,
  checkBikeAlerts,
  listBikeAlerts,
  removeBikeAlert,
} from "./bikeAlerts.ts";
import { openDb } from "./db.ts";

const MIN = 60_000, T0 = Date.parse("2026-12-31T11:00:00Z");
const iso = (min: number) => new Date(T0 + min * MIN).toISOString();

function banc(...releves: [number, number][]) {
  const db = openDb(":memory:");
  db.exec(
    "INSERT INTO bike_stations (code, nom, lat, lng) VALUES ('A', 'Madrid', 0, 0)",
  );
  db.exec(
    "INSERT INTO push_devices (endpoint, p256dh, auth, vapid_key, created_at) VALUES ('x', '', '', '', '')",
  );
  const releve = (min: number, n: number) =>
    db.prepare("INSERT INTO bike_status VALUES ('A', ?, ?, ?, 10)")
      .run(iso(min), iso(min), n);
  for (const [min, n] of releves) releve(min, n);
  return {
    db,
    releve,
    pose: (min: number, body: unknown) =>
      addBikeAlert(db, 1, body, T0 + min * MIN),
    /** Titres en file après un examen à cette minute. */
    examine(min: number) {
      checkBikeAlerts(db, T0 + min * MIN);
      return db.prepare("SELECT title FROM notifications ORDER BY id").all()
        .map((r) => r.title);
    },
    compte: () =>
      db.prepare("SELECT COUNT(*) AS n FROM bike_alerts").get()!.n as number,
  };
}
const BACK = { code: "A", kind: "back" };
const last = (min: number) => ({ code: "A", kind: "last", until: iso(min) });

Deno.test("alerte vélo : un vélo revient, un seul envoi, effacée 10 min après", () => {
  const b = banc([-60, 2], [-1, 0]);
  assertEquals(b.pose(0, BACK), undefined);
  assertEquals(b.examine(1), []);
  b.releve(3, 1);
  assertEquals(b.examine(3), ["1 vélo à Madrid"]);
  assertEquals(listBikeAlerts(b.db, 1, T0 + 3 * MIN), []); // elle ne compte plus
  b.releve(5, 4);
  assertEquals(b.examine(5), ["1 vélo à Madrid"]);
  assertEquals([b.compte(), b.examine(14), b.compte()], [1, [], 0]);
});

Deno.test("alerte vélo : le dernier vélo, ou la station vidée d'un coup", () => {
  for (
    const [n, titre] of [
      [1, "Il ne reste qu'un vélo à Madrid"],
      [0, "Plus de vélo à Madrid"],
    ] as const
  ) {
    const b = banc([-1, 3]);
    assertEquals(b.pose(0, last(60)), undefined);
    b.releve(2, 2);
    assertEquals(b.examine(2), []);
    b.releve(4, n);
    assertEquals(b.examine(4), [titre]);
  }
});

Deno.test("alerte vélo : fin, relevé trop vieux et appareil supprimé", () => {
  const b = banc([-60, 2], [-1, 0]);
  b.pose(0, BACK);
  b.releve(181, 3); // après les 3 h
  assertEquals([b.examine(181), b.compte()], [[], 1]);
  assertEquals([b.examine(191), b.compte()], [[], 0]);

  const c = banc([-1, 3]);
  c.pose(0, last(120));
  c.releve(1, 1);
  assertEquals(c.examine(12), []); // collecte arrêtée depuis 11 min
  c.releve(13, 1);
  assertEquals(c.examine(13).length, 1);
  c.db.exec("DELETE FROM push_devices");
  assertEquals([c.compte(), c.examine(14)], [0, []]);
});

Deno.test("alerte vélo : refus, remplacement et limite", () => {
  const b = banc([-60, 2], [-1, 0]);
  assertEquals(b.pose(0, { ...BACK, code: "Z" }), 400);
  assertEquals(b.pose(0, { code: "A", kind: "autre" }), 400);
  assertEquals(b.pose(0, last(300)), 400);
  assertEquals(b.pose(0, { code: "A", kind: "last" }), 400);
  assertEquals(b.pose(0, last(60)), 409); // déjà vide
  assertEquals(b.pose(20, BACK), 409); // plus de relevé récent
  b.pose(0, BACK);
  b.pose(1, BACK);
  const [seule, ...autres] = listBikeAlerts(b.db, 1, T0 + MIN);
  assertEquals([seule.until, autres], [iso(181), []]);
  removeBikeAlert(b.db, 2, seule.id); // un autre appareil ne peut pas l'annuler
  assertEquals(b.compte(), 1);
  removeBikeAlert(b.db, 1, seule.id);
  assertEquals(b.compte(), 0);

  // Vide depuis plus de 24 h.
  assertEquals(banc([-1500, 2], [-1, 0]).pose(0, BACK), 409);

  const c = banc([-1, 3]);
  for (const code of ["B", "C", "D", "E", "F"]) {
    c.db.prepare(
      "INSERT INTO bike_stations (code, nom, lat, lng) VALUES (?, '', 0, 0)",
    ).run(code);
    c.db.prepare(
      "INSERT INTO bike_alerts (device_id, station_code, kind, until) VALUES (1, ?, 'last', ?)",
    ).run(code, iso(30));
  }
  assertEquals(c.pose(0, last(60)), 429);
  assertEquals(c.pose(31, last(60)), 409);
  c.releve(31, 3);
  assertEquals(c.pose(31, last(60)), undefined); // les autres sont finies
});
