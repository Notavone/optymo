import { assertEquals } from "@std/assert";
import { bikeUse, changesOf, emptySpells, taken } from "./bikeStats.ts";
import { openDb } from "./db.ts";

const MIN = 60_000;
/** Un relevé toutes les 2 min à partir de `start` ; null : relevé manquant. */
const serie = (start: string, counts: (number | null)[]) =>
  counts.flatMap((available, i) =>
    available === null
      ? []
      : [{ at: Date.parse(start) + i * 2 * MIN, available }]
  );
const minutes = (x: { from: number; to: number }[]) =>
  x.map(({ from, to }) => (to - from) / MIN);

Deno.test("vélos : périodes vides, réunies à minuit, coupées aux trous de collecte", () => {
  assertEquals(
    minutes(emptySpells(serie("2026-12-30T23:56:00Z", [1, 0, 0, 0, 2, 0, 1]))),
    [6, 2],
  );
  const trou = [0, 0, null, null, null, null, null, null, 0, 0];
  assertEquals(
    minutes(emptySpells(serie("2026-12-30T12:00:00Z", trou))),
    [2, 2],
  );
  assertEquals(emptySpells(serie("2026-12-30T12:00:00Z", [3, 2])), []);
});

Deno.test("vélos : vélos pris, sans le camion, les trous ni les faux nombres de la nuit", () => {
  const pris = (start: string, counts: (number | null)[]) =>
    taken(serie(start, counts)).map((x) => x.n);
  assertEquals(pris("2026-12-30T12:00:00Z", [9, 8, 9, 6, 2, 1]), [1, 3, 1]); // 6 → 2 : camion
  assertEquals(pris("2026-12-30T12:00:00Z", [9, null, null, 8]), []);
  // 3 h à Paris : aller-retour vers le bas ou vers le haut ignoré, vrai départ gardé.
  assertEquals(pris("2026-12-30T02:10:00Z", [9, 7, 7, 9]), []);
  assertEquals(pris("2026-12-30T02:10:00Z", [7, 9, 9, 7]), []);
  assertEquals(pris("2026-12-30T02:10:00Z", [9, 9, 8, 8, 8, 8, 8, 8]), [1]);
});

Deno.test("vélos : l'historique ne garde que les changements et le bord des trous", () => {
  const trou = [3, 3, 3, 2, 2, null, null, null, null, null, null, 2, 2, 2];
  const t0 = Date.parse("2026-12-30T12:00:00Z");
  assertEquals(
    changesOf(serie("2026-12-30T12:00:00Z", trou))
      .map((r) => [Math.floor((r.at - t0) / MIN), r.available]),
    [[0, 3], [6, 2], [8, 2], [8, null], [22, 2], [26, 2]],
  );
});

Deno.test("vélos : bilan par jour, heure et station", () => {
  const db = openDb(":memory:");
  db.exec(
    "INSERT INTO bike_stations (code, nom, lat, lng) VALUES ('A', 'Madrid', 0, 0)",
  );
  const add = db.prepare("INSERT INTO bike_status VALUES ('A', ?, ?, ?, 10)");
  for (const r of serie("2026-12-30T12:54:00Z", [3, 2, 1, 0, 0, 1])) {
    const at = new Date(r.at).toISOString();
    add.run(at, at, r.available);
  }
  assertEquals(bikeUse(db, "2026-12-30T00:00:00.000Z"), {
    spells: [{ day: "2026-12-30", nom: "Madrid", minutes: 4 }],
    uses: [
      { day: "2026-12-30", hour: "13", nom: "Madrid", n: 2 },
      { day: "2026-12-30", hour: "14", nom: "Madrid", n: 1 },
    ],
  });
});
