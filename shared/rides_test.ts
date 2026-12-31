import { assertEquals } from "@std/assert";
import { type Seen, toProve, track } from "./rides.ts";
import type { TripAnswer, TripLeg } from "./trips.ts";

const NOON = Date.parse("2026-12-31T12:00:00.000Z"), MIN = 60_000;
const LAT = 47.63, LNG = 6.85, M = 1 / 111_195; // degrés de latitude par mètre
const north = (m: number): [number, number] => [LAT + m * M, LNG];
const times = (from: number, to: number) => ({
  start: new Date(NOON + from * MIN).toISOString(),
  end: new Date(NOON + to * MIN).toISOString(),
});
const bus = (path = 0) =>
  ({ kind: "bus", ligne: "3", path, ...times(0, 10) }) as TripLeg;

/** Positions (minute, mètres vers le nord, écart et précision en mètres) l'une après l'autre ; rend ce qui est confirmé. */
function ride(
  legs: TripLeg[],
  points: [number, number, number?, number?][],
  paths: TripAnswer["paths"] = [[north(0), north(1000), north(2000)]],
) {
  let seen: Seen = {};
  for (const [min, m, off = 0, accuracy = 10] of points) {
    const at = { lat: LAT + m * M, lng: LNG + off * M * 1.484, accuracy };
    seen = track(seen, { trip: { legs }, paths }, at, NOON + min * MIN);
  }
  return Object.values(seen).flatMap((s) => s.rides ?? []);
}
const LINE = { kind: "ligne", code: "3", seconds: 600, meters: 2000 };

Deno.test("voyage : confirmé par la montée et la descente, ou la moitié du parcours", () => {
  assertEquals(ride([bus()], [[-2, 0], [11, 2000]]), [LINE]);
  assertEquals(ride([bus()], [[3, 400], [7, 1500, 80]]), [LINE]);
  // Une seule fois, même si les positions continuent.
  assertEquals(ride([bus()], [[0, 0], [8, 1800], [10, 2000]]), [LINE]);
});

Deno.test("voyage : non confirmé sans avancer assez, dans le bon sens, à l'heure et sur le tracé", () => {
  const refused: [number, number, number?, number?][][] = [
    [],
    [[0, 0], [5, 30], [10, 0]], // resté à l'arrêt
    [[10, 2000]], // une seule position
    [[0, 0], [4, 800]], // moins de la moitié
    [[0, 2000], [10, 0]], // sens inverse
    [[-20, 0], [-10, 2000]], // trop tôt
    [[0, 0], [25, 2000]], // trop tard
    [[0, 0, 200], [10, 2000, 200]], // une autre rue
    [[0, 0], [10, 2000, 0, 500]], // position imprécise
  ];
  for (const points of refused) {
    assertEquals(ride([bus()], points), [], JSON.stringify(points));
  }
});

Deno.test("voyage : une boucle n'est pas confirmée depuis son départ", () => {
  const loop: TripAnswer["paths"] = [[north(0), north(1000), north(0)]];
  assertEquals(ride([bus()], [[0, 0], [5, 0], [10, 0]], loop), []);
  const back: TripAnswer["paths"] = [[north(0), north(1000), north(200)]];
  assertEquals(ride([bus()], [[0, 0], [3, 500]], back), []);
  assertEquals(ride([bus()], [[0, 0], [5, 1000]], back), [
    { ...LINE, meters: 1800 },
  ]);
});

Deno.test("voyage : un tracé qui revient près de l'arrêt ne confirme pas celui qui attend", () => {
  const east = (
    m: number,
  ): [number, number] => [LAT + m * M, LNG + 90 * M * 1.484];
  const back = [[north(0), north(1000), east(1000), east(0)]];
  assertEquals(ride([bus()], [[-3, 0], [-2, 0, 85], [-1, 0]], back), []);
  assertEquals(ride([bus()], [[0, 0], [6, 700, 85]], back).length, 1);
});

Deno.test("voyage : un bus en retard se confirme encore quand ses heures redeviennent théoriques", () => {
  const paths: TripAnswer["paths"] = [[north(0), north(2000)]];
  const at = (m: number) => ({ lat: north(m)[0], lng: LNG, accuracy: 10 });
  const late = { ...bus(), ...times(15, 25) } as TripLeg;
  const seen = track(
    {},
    { trip: { legs: [late] }, paths },
    at(0),
    NOON + 15 * MIN,
  );
  const end = track(
    seen,
    { trip: { legs: [bus()] }, paths },
    at(2000),
    NOON + 26 * MIN,
  );
  assertEquals(end[0].rides, [LINE]);
});

Deno.test("voyage : chaque étape est jugée seule, un vélo compte aux deux stations", () => {
  const station = (code: string) => ({ code, nom: code });
  const legs = [
    { kind: "walk", path: 0, ...times(-5, 0) },
    bus(0),
    {
      kind: "bike",
      path: 1,
      meters: 1510,
      from: station("st_a"),
      to: station("st_b"),
      ...times(20, 30),
    },
    { kind: "own", path: 1, ...times(20, 30) },
  ] as TripLeg[];
  const paths = [[north(0), north(2000)], [north(2000), north(3500)]];
  const bike = { seconds: 600, meters: 1510 };
  assertEquals(ride(legs, [[20.5, 2000], [30, 3500]], paths), [
    { kind: "prise", code: "st_a", ...bike },
    { kind: "retour", code: "st_b", ...bike },
  ]);
  // À prouver : ni la marche, ni son propre vélo, ni une étape déjà confirmée.
  const shown = { trip: { legs }, paths };
  const due = (seen: Seen) =>
    toProve(seen, shown, NOON + 18 * MIN).map((x) => x.i);
  assertEquals(due({}), [1, 2]);
  assertEquals(due({ 1: { low: 0, far: 2000, end: 0, rides: [] } }), [2]);
});
