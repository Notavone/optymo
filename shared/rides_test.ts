import { assertEquals } from "@std/assert";
import {
  nextRing,
  type Ring,
  ringText,
  type Seen,
  toProve,
  track,
} from "./rides.ts";
import type { BusLeg, TripAnswer, TripLeg } from "./trips.ts";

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

/** Bus parti à la minute `from`, un arrêt tous les 500 m vers le nord, aux minutes `mins`. */
const line = (from: number, ...mins: number[]) =>
  ({
    ...bus(),
    ...times(from, mins.at(-1)!),
    stops: [from, ...mins].map((min, i) => ({
      nom: `Arrêt ${i}`,
      code: null,
      lat: north(i * 500)[0],
      lng: LNG,
      at: times(min, min).start,
    })),
  }) as BusLeg;

/** Alerte après des positions (minute, mètres vers le nord, précision ; null : sans position), et les minutes où elle sonne. */
function rings(
  legs: TripLeg[],
  points: [number, number | null, number?][],
  paths: TripAnswer["paths"] = [[north(0), north(2000)]],
  ring: Ring | null = null,
) {
  const rung: number[] = [];
  for (const [min, m, accuracy = 10] of points) {
    const at = m === null ? null : { lat: north(m)[0], lng: LNG, accuracy };
    const next = nextRing(
      ring,
      { trip: { legs }, paths },
      at,
      NOON + min * MIN,
    );
    if (next?.state === "rung" && next !== ring) rung.push(min);
    ring = next;
  }
  return { ring, rung, due: ring && (ring.due - NOON) / MIN };
}

Deno.test("descente : à l'arrêt précédent, et au moins 75 s avant", () => {
  const far = line(0, 2, 4, 6), near = line(0, 2, 4, 4.5);
  assertEquals(rings([far], [[-5, null]]).due, 4);
  assertEquals(rings([near], [[-5, null]]).due, 3.25);
  const text = (leg: BusLeg) => ringText(leg, rings([leg], [[-5, null]]).ring!);
  assertEquals(text(far), {
    title: "Descendez au prochain arrêt",
    body: "Arrêt 3, juste après Arrêt 2. Ligne 3.",
  });
  assertEquals(text(near).title, "Préparez-vous à descendre");
});

Deno.test("descente : suit le retard du téléphone et ne sonne pas à l'arrêt de montée", () => {
  const leg = line(0, 2, 4, 6);
  // En avance à l'arrêt, puis bus en retard de 5 min : l'alerte recule avec lui, et sonne une seule fois.
  const waiting: [number, number][] = [-8, -2, 0, 2, 4, 5].map((t) => [t, 0]);
  assertEquals(rings([leg], waiting), {
    rung: [],
    due: 9,
    ring: {
      leg: 0,
      end: leg.end,
      late: 5 * MIN,
      due: NOON + 9 * MIN,
      state: "planned",
    },
  });
  assertEquals(
    rings([leg], [...waiting, [7, 500], [8.9, 970], [9, 1000], [10, 1250]])
      .rung,
    [9],
  );
  // Bus en avance d'une minute.
  assertEquals(rings([leg], [[0, 250], [1, 500]]).due, 3);
  // Un seul arrêt : pas avant d'être parti.
  const short = line(0, 1);
  assertEquals(rings([short], [[-1, 0], [0, 0], [3, 0]]).rung, []);
  assertEquals(rings([short], [[3, 0], [3.3, 200], [3.6, 250]]).rung, [3.6]);
});

Deno.test("descente : rien une fois arrivé, puis le bus suivant", () => {
  const legs = [line(0, 2, 4, 6), line(10, 12, 14, 16)];
  const next = rings(legs, [[3, 750], [6, 1500]]);
  assertEquals([next.rung, next.ring?.leg, next.ring?.state], [[], 0, "over"]);
  assertEquals(rings(legs, [[3, 750], [6, 1500], [6.1, null]]).due, 14);
  // Appareil endormi jusqu'après l'arrêt : trop tard pour sonner.
  assertEquals(rings(legs, [[3, 750], [20, null]]).ring?.state, "over");
  const both = rings(legs, [[3, 750], [4, 1000], [5, null], [14, null], [
    30,
    null,
  ]]);
  assertEquals([both.rung, both.ring?.leg], [[4, 14], 1]);
});

Deno.test("descente : une position inutilisable garde le retard connu, sauf si les heures changent", () => {
  const leg = line(0, 2, 4, 6), { ring } = rings([leg], [[3, 250]]);
  assertEquals(ring?.late, 2 * MIN);
  const lost: [number, number | null, number?][] = [[3.5, 250, 500]];
  assertEquals(rings([leg], lost, undefined, ring).due, 6);
  assertEquals(rings([line(1, 3, 5, 7)], lost, undefined, ring).due, 5);
});

Deno.test("descente : un tracé qui repasse au même endroit garde le retard connu", () => {
  const leg = line(0, 2, 4, 6);
  leg.stops[3] = { ...leg.stops[3], lat: LAT }; // demi-tour : 1000 m, puis retour
  const back: TripAnswer["paths"] = [[north(0), north(1000), north(0)]];
  const { ring } = rings([leg], [[0, 0], [2, 0], [4, 0]], back);
  // À 500 m après 6 min : en retard de 4 min à l'aller, ou de 1 min au retour.
  assertEquals(rings([leg], [[6, 500]], back, ring).ring?.late, 4 * MIN);
  assertEquals(rings([leg], [[6, 500]], back).ring?.late, MIN);
});
