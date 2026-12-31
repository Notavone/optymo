import { assertEquals } from "@std/assert";
import { openDb } from "./db.ts";
import { reportStation, stationProblems } from "./stationReports.ts";

const T0 = Date.parse("2026-12-31T12:00:00Z"), MIN = 60_000;
const iso = (min: number) => new Date(T0 + min * MIN).toISOString();

function banc(...counts: number[]) {
  const db = openDb(":memory:");
  // Un relevé toutes les 2 min, le premier 2 min avant le signalement.
  counts.forEach((n, i) =>
    db.prepare("INSERT INTO bike_status VALUES ('A', ?, ?, ?, 20)")
      .run(iso(2 * i - 2), iso(2 * i - 2), n)
  );
  return db;
}
const problems = (db: ReturnType<typeof banc>, min: number) =>
  stationProblems(db, "A", T0 + min * MIN).map((p) => [p.kind, p.n, p.last]);

Deno.test("problème de station : effacé par un départ, pas par le camion ni un retour", () => {
  for (
    const [counts, reste] of [
      [[8, 8, 8, 7], false],
      [[8, 8, 8, 3], true], // camion
      [[8, 8, 9, 9], true],
      [[9, 8, 8, 8], true], // parti avant le signalement
    ] as [number[], boolean][]
  ) {
    const db = banc(...counts);
    reportStation(db, "A", "take", "x", T0 - MIN);
    reportStation(db, "A", "return", "x", T0 - MIN);
    assertEquals(
      problems(db, 10).map(([kind]) => kind),
      reste ? ["return", "take"] : ["return"],
    );
  }
});

Deno.test("problème de station : un par appareil, renouvelé, fini après 24 h", () => {
  const db = banc(8, 8, 7);
  reportStation(db, "A", "take", "x", T0);
  reportStation(db, "A", "take", "y", T0 + 3 * MIN); // après le départ vu à +2
  assertEquals(problems(db, 4), [["take", 1, iso(3)]]);
  reportStation(db, "A", "take", "x", T0 + 5 * MIN);
  assertEquals(problems(db, 6), [["take", 2, iso(5)]]);
  assertEquals(problems(db, 24 * 60 + 4), [["take", 1, iso(5)]]);
  assertEquals(problems(db, 24 * 60 + 6), []);
  assertEquals(stationProblems(db, "B", T0), []);
});
