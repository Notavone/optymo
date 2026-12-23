import { assert, assertEquals, assertThrows } from "@std/assert";
import { measure, projectOnPath } from "../shared/geoUtils.ts";
import type { Shape } from "./collector.ts";
import { emptyModel } from "./predictor.ts";
import {
  detourAt,
  jourNormal,
  type Monde,
  neigeAt,
  ouvrirSim,
  ralentissement,
  rng,
  simulerJour,
} from "./simulate.ts";

const MIN = 60_000;
const JOUR = Temporal.PlainDate.from("2027-01-05");
const MINUIT = JOUR.toZonedDateTime("Europe/Paris").epochMilliseconds;

/** Ligne droite de 4 km vers l'est, un arrêt tous les 500 m, une course à 8 h. */
function monde(): Monde {
  const at = (m: number) => ({ lat: 47.64, lng: 6.8 + m / 74_900 });
  const shape: Shape = {
    shape_id: "UN1",
    ligne: "1",
    path: [at(0), at(4000)],
    stops: Array.from({ length: 9 }, (_, i) => ({
      code: `s${i}`,
      along: i * 500,
    })),
    ends: ["A", "B"],
  };
  const dep = 8 * 3600;
  const trip = {
    id: "",
    ligne: "1",
    trace: "UN1",
    seq: new Int32Array(),
    service: "S",
    times: new Map(shape.stops.map((s, i) => [s.code, {
      arr: dep + i * 100,
      dep: dep + i * 100,
      first: i === 0,
    }])),
    shape_id: "UN1",
    course: "B",
    dep,
    end: dep + 800,
  };
  return {
    shapes: new Map([["UN1", shape]]),
    paths: new Map([["UN1", measure(shape.path)]]),
    timetable: {
      stops: [],
      trips: new Map([["UN1", [trip]]]),
      blocks: [[trip]],
      calendar: [],
      dates: [],
      active: new Map([["20270105", new Set(["S"])]]),
    },
    model: emptyModel(),
    alea: [[0], [0], [0]],
    vacances: [],
    feries: new Set(),
  };
}
const SANS = { ecole: new Map(), pluie: 0, neige: 0 };
const simuler = (jour = jourNormal(), graine = 1) =>
  simulerJour(monde(), JOUR, SANS, new Map(), jour, rng(graine));

Deno.test("simulerJour : même tirage, même journée ; un autre tirage en donne une autre", () => {
  const a = simuler();
  assert(a.passages.length >= 7);
  assertEquals(a, simuler());
  assert(JSON.stringify(a) !== JSON.stringify(simuler(jourNormal(), 2)));
});

Deno.test("simulerJour : aucun bus ne passe dans une zone bloquée, puis il repart", () => {
  // Zone de 200 m autour du 5e arrêt (2 000 m), fermée de 8 h à 8 h 40.
  const to = MINUIT + (8 * 60 + 40) * MIN;
  const jour = {
    ...jourNormal(),
    blocages: [{
      lat: 47.64,
      lng: 6.8 + 2000 / 74_900,
      rayon: 200,
      from: MINUIT + 8 * 60 * MIN,
      to,
      annonce: false,
    }],
  };
  const { passages } = simuler(jour);
  const t = (stop: string) => passages.find((p) => p.stop === stop)!.t;
  assert(t("s3") < to - 20 * MIN);
  assert(t("s4") >= to - MIN); // l'heure d'un relevé est juste à quelques secondes près
  assert(t("s8") > t("s4"));
});

Deno.test("simulerJour : une rue fermée fait sauter ses arrêts, pas les autres", () => {
  const { passages } = simuler({
    ...jourNormal(),
    deviations: [{ lat: 47.64, lng: 6.8 + 2000 / 74_900, rayon: 200 }],
  });
  const vus = new Set(passages.map((p) => p.stop));
  assert(!vus.has("s4"));
  assert(vus.has("s2") && vus.has("s7"));
});

Deno.test("simulerJour : dans une rue nord-sud aussi, un détour éloigne le bus de son tracé", () => {
  const m = monde(), shape = m.shapes.get("UN1")!;
  shape.path = [{ lat: 47.64, lng: 6.8 }, {
    lat: 47.64 + 4000 / 111_195,
    lng: 6.8,
  }];
  m.paths.set("UN1", measure(shape.path));
  const jour = {
    ...jourNormal(),
    deviations: [{ lat: 47.64 + 2000 / 111_195, lng: 6.8, rayon: 200 }],
  };
  const { positions } = simulerJour(m, JOUR, SANS, new Map(), jour, rng(1));
  const ecart = Math.max(
    ...positions.map((p) => projectOnPath(shape.path, p).offset),
  );
  assert(ecart > 150 && ecart < 180, `${ecart}`);
});

Deno.test("detourAt : juste avant un virage à droite, le détour reste loin des deux rues", () => {
  const coin = { lat: 47.64, lng: 6.8 + 1000 / 74_900 };
  const path = measure([
    { lat: 47.64, lng: 6.8 },
    coin,
    { lat: 47.64 - 1000 / 111_195, lng: coin.lng },
  ]);
  for (const along of [900, 950, 990, 1010, 1050]) {
    const p = detourAt(path, along, [path]);
    const { offset } = projectOnPath(path.path, p);
    assert(offset > 100, `${along} : ${offset}`);
  }
});

Deno.test("ralentissement : pointe scolaire les jours de classe seulement, neige encore au sol après l'averse", () => {
  const m = monde(),
    effets = {
      ecole: new Map<string, [number, number]>([["1", [0.3, 0.2]]]),
      pluie: 0,
      neige: 0.5,
    };
  const huit = MINUIT + 8 * 60 * MIN;
  const at = (mm: Monde) => ralentissement(mm, effets, new Map(), "1", huit);
  assertEquals(at(m), 1.3);
  assertEquals(at({ ...m, vacances: [[MINUIT, MINUIT + 24 * 60 * MIN]] }), 1);
  const h = huit / 3600_000;
  assertEquals(neigeAt(new Map([[h - 5, [3, 3, -1]]]), huit), 1);
  assertEquals(neigeAt(new Map([[h - 13, [3, 3, 2]]]), huit), 0);
});

Deno.test("ouvrirSim refuse la vraie base", () => {
  assertThrows(() => ouvrirSim("data/optymo.db"), Error, "Refus");
});
