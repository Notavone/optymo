import { assertEquals } from "@std/assert";
import type { Shape } from "./collector.ts";
import { busyLines, punctuality, ranking, totalBy } from "./punctuality.ts";
import type { GtfsTrip, Timetable } from "./timetable.ts";

const shape = (shape_id: string): Shape => ({
  shape_id,
  ligne: "1",
  path: [],
  stops: [{ code: "a", along: 0 }, { code: "b", along: 500 }, {
    code: "c",
    along: 1000,
  }],
  ends: ["A", "C"],
});
const shapes = new Map(["UN1", "SN1"].map((id) => [id, shape(id)]));
// Une course toutes les 10 min de 8 h à 8 h 50 : arrêt b 5 min après le départ, c 10 min après.
const trips = Array.from({ length: 6 }, (_, i): GtfsTrip => {
  const dep = 8 * 3600 + i * 600;
  const at = (s: number) => ({ arr: dep + s, dep: dep + s, first: s === 0 });
  return {
    id: `${i}`,
    ligne: "1",
    trace: "UN1",
    seq: new Int32Array(),
    service: "S",
    times: new Map([["a", at(0)], ["b", at(300)], ["c", at(600)]]),
    shape_id: "UN1",
    course: "Gare",
    dep,
    end: dep + 600,
  };
});
const timetable: Timetable = {
  stops: [],
  trips: new Map([["UN1", trips], ["UN0", trips]]), // ancien numéro du même tracé : pas compté deux fois
  blocks: [trips],
  calendar: [],
  dates: [{ service_id: "S", date: "20261222", exception_type: "1" }],
  active: new Map(),
};
const pass = (hms: string, stop_code = "b", shape_id = "UN1") => ({
  pupitre: "p",
  course: "GARE",
  shape_id,
  stop_code,
  t: Date.parse(`2026-12-22T${hms}+01:00`),
});

Deno.test("punctuality : avance, à l'heure et retard ; un passage manqué ne décale pas les suivants", () => {
  // Prévus à b : 8 h 05, 15, 25, 35, 45, 55. Celui de 8 h 25 n'a pas été détecté.
  const rows = punctuality(
    [
      pass("08:03:30"), // 1 min 30 d'avance
      pass("08:16:00"),
      pass("08:36:00"),
      pass("08:51:30"), // 6 min 30 de retard
      pass("08:59:00"),
    ],
    shapes,
    timetable,
  );
  assertEquals(rows, [
    { day: "2026-12-22", ligne: "1", hour: "08", early: 1, ok: 3, late: 1 },
  ]);
});

Deno.test("punctuality : terminus, suburbain, tracé inconnu et jour sans horaire ne comptent pas", () => {
  const others = [
    pass("08:00:00", "a"),
    pass("08:10:00", "c"),
    pass("08:05:00", "b", "SN1"),
    pass("08:05:00", "b", "UN9"),
    { ...pass("08:05:00"), t: Date.parse("2026-12-23T08:05:00+01:00") },
  ];
  assertEquals(punctuality(others, shapes, timetable), []);
  assertEquals(punctuality([pass("08:05:00")], shapes, null), []);
});

Deno.test("totalBy additionne par clé, dans l'ordre des nombres", () => {
  const row = (ligne: string, ok: number, late: number) => ({
    ligne,
    ok,
    late,
  });
  assertEquals(
    totalBy([row("10", 1, 0), row("2", 2, 1), row("10", 3, 4)], "ligne", [
      "ok",
      "late",
    ]),
    [{ key: "2", ok: 2, late: 1 }, { key: "10", ok: 4, late: 4 }],
  );
});

/** Un jour d'une ligne : `ok` bus à l'heure sur `n` passages. */
const lineDay = (day: string, ligne: string, ok: number, n = 300) => ({
  day,
  ligne,
  early: 0,
  ok,
  late: n - ok,
});

Deno.test("busyLines : 300 passages par jour où il y a des données", () => {
  const rows = [
    lineDay("2026-12-01", "1", 200),
    lineDay("2026-12-03", "1", 250), // le 2 n'a aucune donnée : il ne compte pas
    lineDay("2026-12-01", "2", 100),
    lineDay("2026-12-03", "2", 100, 299),
    lineDay("2026-12-03", "3", 500, 600),
    lineDay("2026-12-04", "2", 300),
  ];
  assertEquals([...busyLines(rows, "2026-12-01", "2026-12-03")], [
    ["1", { ok: 450, n: 600 }],
    ["3", { ok: 500, n: 600 }],
  ]);
});

Deno.test("ranking : par progrès sur les 30 jours d'avant ; sans historique, pas classée", () => {
  const rows = [
    // Il y a 31 jours : hors de l'habitude.
    lineDay("2026-11-30", "1", 0),
    lineDay("2026-12-01", "1", 240), // 0,8
    lineDay("2026-12-01", "2", 285), // 0,95
    lineDay("2026-12-01", "3", 120), // 0,4
    lineDay("2026-12-31", "1", 270), // +0,1
    lineDay("2026-12-31", "2", 285), // 0
    lineDay("2026-12-31", "3", 180), // +0,2
    lineDay("2026-12-31", "4", 300),
    lineDay("2027-01-01", "2", 300), // après la période
  ];
  const r = ranking(rows, "2026-12-31", "2026-12-31");
  assertEquals(r.map((x) => x.ligne), ["3", "1", "2"]);
  assertEquals(r[1], { ligne: "1", share: 0.9, usual: 0.8, n: 300 });
});
