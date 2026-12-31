import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { makeShape } from "./collector.ts";
import { type Db, openDb } from "./db.ts";
import { emptyModel } from "./predictor.ts";
import {
  addReport,
  alongWith,
  checkReports,
  isPlausible,
  recentReports,
  verdictOf,
  weightOf,
} from "./reports.ts";

// Ligne droite vers le nord : 0,009° ≈ 1 km ; arrêts A, B, C tous les kilomètres.
const at = (km: number) => ({ lat: 47 + km * 0.0089932, lng: 6.8 });
const stops = ["A", "B", "C"].map((code, i) => ({ code, nom: code, ...at(i) }));
const shape = makeShape("S1", "1", [at(0), at(1), at(2)], stops);
const shapes = new Map([["S1", shape]]);
const T = Date.parse("2026-12-22T10:00:00.000Z");
const iso = (t: number) => new Date(t).toISOString();
const min = (m: number) => m * 60_000;

const report = {
  stop_code: "B",
  pupitre: "p",
  ligne: "1",
  course: "C",
  shape_id: "S1",
  present: true,
};
const user = (db: Db, id: number, trusted = 0) =>
  db.prepare("INSERT INTO users VALUES (?, ?, 'x', 'x', ?)")
    .run(id, `u${id}`, trusted);
const position = (db: Db, km: number, t: number, course = "C") =>
  db.prepare(
    "INSERT INTO positions (pupitre, ligne, course, horodate, lat, lng, fetched_at) VALUES ('p', '1', ?, ?, ?, ?, ?)",
  ).run(course, iso(t), at(km).lat, at(km).lng, iso(t));
const arrivals = (db: Db) =>
  db.prepare("SELECT stop_code, arrived_at FROM arrivals").all()
    .map((a) => ({ ...a }));
const verdicts = (db: Db) =>
  db.prepare("SELECT verdict FROM reports ORDER BY id").all()
    .map((r) => r.verdict);
const history = (db: Db, userId: number, ok: number, ko: number) => {
  for (let i = 0; i < ok + ko; i++) {
    db.prepare(
      "INSERT INTO reports VALUES (NULL, '2026-12-01T00:00:00.000Z', 'B', 'p', '1', 'C', 'S1', 1, ?, 0.3, ?)",
    ).run(userId, i < ok ? 1 : 0);
  }
};

Deno.test("signalements : confiance selon l'auteur", () => {
  const db = openDb(":memory:");
  user(db, 1), user(db, 2, 1);
  assertEquals(weightOf(db, null), 0.3);
  assertAlmostEquals(weightOf(db, 1), 1 / 3);
  assertEquals(weightOf(db, 2), 1);
  history(db, 1, 10, 0);
  assertAlmostEquals(weightOf(db, 1), 11 / 13);
  history(db, 1, 0, 10);
  assertAlmostEquals(weightOf(db, 1), 11 / 23);
});

Deno.test("signalements : la place du bus est corrigée selon la confiance", () => {
  // Bus vu à 500 m, 30 s avant le signalement : à 18 km/h (modèle vide), estimé à 650 m.
  const me = { shape, along: 500, trip: null };
  const place = (present: number, weight: number, still = false) =>
    alongWith(emptyModel(), me, T - 30_000, still, {
      at: iso(T),
      stop_code: "B",
      present,
      weight,
    })!;
  const b = shape.stops[1].along;
  assertAlmostEquals(place(1, 1), b, 0.1);
  assertAlmostEquals(place(1, 0.3), 650 + 0.3 * (b - 650), 1);
  assertAlmostEquals(place(0, 1), 500, 0.1);
  assertAlmostEquals(place(0, 0.3), 650 - 0.3 * 150, 1);
  assertAlmostEquals(place(0, 0.3, true), 500, 0.1); // immobile : il n'a pas bougé
  // Vu juste après l'arrêt : le GPS date à 15 s près, le bus peut y être encore.
  const past = (present: number) =>
    alongWith(emptyModel(), { ...me, along: b + 50 }, T, false, {
      at: iso(T),
      stop_code: "B",
      present,
      weight: 1,
    });
  assertAlmostEquals(past(1)!, b, 0.1);
  assertEquals(past(0), null);
  // Arrêt déjà dépassé selon le GPS : rien à corriger.
  assertEquals(
    alongWith(emptyModel(), { ...me, along: 1500 }, T, false, {
      at: iso(T),
      stop_code: "B",
      present: 1,
      weight: 1,
    }),
    null,
  );
});

Deno.test("signalements : un bus suivi se dit autour de l'arrêt attendu, jamais derrière le GPS", () => {
  const line = {
    stops: ["A", "B", "C", "D", "E", "F"].map((code, i) => ({
      code,
      along: i * 400,
    })),
  };
  const where = (gps: number, here: number) =>
    line.stops.filter((s) => isPlausible(line, s.code, gps, here))
      .map((s) => s.code).join("");
  assertEquals(where(350, 900), "BCDEF"); // C passé d'après nous seulement ; D attendu, à 2 rangs près
  assertEquals(where(950, 960), "DEF"); // vu 150 m après C : il n'y est plus
  assertEquals(where(850, 900), "CDEF"); // à 50 m : il peut y être encore
  assertEquals(where(0, 0), "ABC"); // au départ
  assertEquals(where(1650, 2100), "EF"); // après le dernier arrêt
  assertEquals(isPlausible(line, "Z", 0, 0), false);
});

Deno.test("signalements : le GPS confirme, dément ou ne dit rien", () => {
  const verdict = (present: number, a: number, b: number, gap = 1) =>
    verdictOf(
      shape,
      { stop_code: "B", present },
      T,
      { ...at(a), t: T - min(gap / 2) },
      { ...at(b), t: T + min(gap / 2) },
    );
  assertEquals(verdict(1, 0.8, 1.2), { ok: true, between: true });
  assertEquals(verdict(1, 0.7, 0.95), { ok: true, between: false }); // le bus arrive
  assertEquals(verdict(1, 0.2, 0.5).ok, false);
  assertEquals(verdict(1, 0.2, 1.5, 8), { ok: true, between: true });
  assertEquals(verdict(1, 0.2, 1.5, 11).ok, null);
  assertEquals(verdict(0, 0.2, 0.5).ok, true);
  assertEquals(verdict(0, 0.9, 1.1).ok, false);
  assertEquals(verdict(0, 0.2, 0.5, 5).ok, null);
  const off = { lat: 47, lng: 7, t: T + min(1) };
  assertEquals(
    verdictOf(shape, { stop_code: "B", present: 1 }, T, {
      ...at(0.5),
      t: T - min(1),
    }, off).ok,
    null,
  );
});

Deno.test("signalements : un signaleur de confiance fait foi sur le passage GPS", () => {
  const db = openDb(":memory:");
  user(db, 1, 1);
  assertEquals(addReport(db, report, 1, T), { id: 1, weight: 1 });
  assertEquals(addReport(db, report, 1, T + 1000), null); // même réponse : ignorée
  assertEquals(addReport(db, report, null, T), { id: 2, weight: 0.3 });
  const gps = db.prepare(
    "INSERT OR IGNORE INTO arrivals (pupitre, ligne, course, shape_id, stop_code, arrived_at) VALUES ('p', '1', 'C', 'S1', 'B', ?)",
  );
  gps.run(iso(T + 20_000));
  assertEquals(arrivals(db), [{ stop_code: "B", arrived_at: iso(T) }]);
  // Au départ du tracé, il attend : signalé, mais pas appris.
  assertEquals(addReport(db, { ...report, stop_code: "A" }, 1, T, false), {
    id: 3,
    weight: 1,
  });
  assertEquals(arrivals(db).length, 1);
  assertEquals(recentReports(db, iso(T - 1)).length, 3);
});

Deno.test("signalements : un compte fiable ne comble qu'un trou du GPS", () => {
  const learned = (userId: number | null, gapMin: number) => {
    const db = openDb(":memory:");
    user(db, 1);
    history(db, 1, 10, 0);
    position(db, 0.5, T - min(gapMin / 2));
    addReport(db, report, userId, T);
    assertEquals(arrivals(db), []);
    checkReports(db, shapes, T + 1000); // pas encore de relevé suivant
    assertEquals(verdicts(db).at(-1), null);
    position(db, 1.5, T + min(gapMin / 2));
    checkReports(db, shapes, T + min(gapMin));
    assertEquals(verdicts(db).at(-1), 1);
    return arrivals(db);
  };
  assertEquals(learned(1, 6), [{ stop_code: "B", arrived_at: iso(T) }]);
  assertEquals(learned(1, 2), []); // le GPS suffit
  assertEquals(learned(null, 6), []); // sans compte : pas assez sûr pour apprendre
});

Deno.test("signalements : démenti, changement de course, doublon et ordre", () => {
  const db = openDb(":memory:");
  user(db, 1), user(db, 2, 1);
  position(db, 0.1, T - 30_000);
  addReport(db, { ...report, present: false }, 2, T - 1000);
  addReport(db, report, 1, T);
  addReport(db, report, 1, T + 1000); // même réponse : ignorée
  addReport(db, { ...report, present: false }, null, T + 2000);
  assertEquals(
    recentReports(db, iso(T - min(5))).map((r) => r.weight === 1),
    [false, false, true],
  );
  position(db, 0.4, T + 30_000);
  checkReports(db, shapes, T + min(1));
  assertEquals(verdicts(db), [1, 0, 1]);
  addReport(db, report, null, T + min(1));
  position(db, 1.9, T + min(2), "A");
  checkReports(db, shapes, T + min(3));
  assertEquals(verdicts(db).at(-1), null);
});

Deno.test("signalements : une base d'avant reçoit la colonne trusted", () => {
  Deno.mkdirSync("data", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: "data", suffix: ".db" });
  try {
    const old = new DatabaseSync(path);
    old.exec(
      "CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password TEXT, created_at TEXT); INSERT INTO users VALUES (1, 'lea', 'x', 'x')",
    );
    old.close();
    const db = openDb(path);
    assert(weightOf(db, 1) < 1);
    db.exec("UPDATE users SET trusted = 1 WHERE username = 'lea'");
    assertEquals(weightOf(db, 1), 1);
    db.close();
  } finally {
    for (const s of ["", "-wal", "-shm"]) {
      try {
        Deno.removeSync(path + s);
      } catch { /* absent */ }
    }
  }
});
