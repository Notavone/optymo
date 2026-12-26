import { assert, assertEquals } from "@std/assert";
import {
  etasAhead,
  findJourneys,
  idOf,
  type Journey,
  KEY_RE,
  keyOf,
  type Live,
  type Names,
  nextRun,
  type Problem,
  remake,
  type Run,
  runsBetween,
  withLive,
} from "./journeys.ts";
import type { Shape } from "./collector.ts";
import type { GtfsTrip, Timetable, Trip } from "./timetable.ts";

const MIN = 60_000;
const T0 = Date.parse("2026-12-21T08:00:00+01:00");
const at = (min: number) => T0 + min * MIN;

/** Course de `ligne` : [arrêt, minute de passage après 8 h]. */
const course = (
  id: string,
  ligne: string,
  passages: [number, number][],
  pupitre: string | null = null,
): Run => ({
  trip: { id, ligne } as GtfsTrip,
  midnight: 0,
  stops: passages.map(([s]) => s),
  arr: passages.map(([, m]) => at(m)),
  dep: passages.map(([, m]) => at(m)),
  pupitre,
});
const probleme = (runs: Run[], p: Partial<Problem> = {}): Problem => ({
  runs,
  net: { foot: Array.from({ length: 10 }, () => []), docks: [], ride: [] },
  from: { stops: [[0, 2 * MIN]], stations: [] },
  to: { stops: [[9, 3 * MIN]], stations: [] },
  walk: null,
  own: null,
  at: T0,
  arriveBy: false,
  bus: true,
  velo: false,
  pied: false,
  maxBuses: 3,
  bikes: () => true,
  places: () => true,
  ...p,
});
const lignes = (js: Journey[]) => js.map((j) => j.lines);
const minutes = (j: Journey) => [j.start, j.end].map((t) => (t - T0) / MIN);

Deno.test("trajet direct : on part pour être à l'arrêt 2 min avant le bus", () => {
  const [j] = findJourneys(
    probleme([course("a", "1", [[0, 10], [5, 15], [9, 20]])]),
  );
  assertEquals(j.steps.map((s) => s.kind), ["walk", "bus", "walk"]);
  assertEquals(minutes(j), [6, 23]);
  assertEquals([j.walk, j.buses, j.tight], [5 * MIN, 1, false]);
});

Deno.test("trajet : le bus qui part pendant la marche est raté, le suivant est pris", () => {
  const js = findJourneys(probleme([
    course("a", "1", [[0, 2], [9, 12]]),
    course("b", "1", [[0, 4], [9, 14]]),
  ]));
  assertEquals(js.map(minutes), [[0, 17]]); // b : 2 min de marche, 2 min d'attente
});

Deno.test("correspondances : autant que permis, pas plus", () => {
  const runs = [
    course("a", "1", [[0, 5], [1, 10]]),
    course("b", "2", [[1, 20], [2, 25]]),
    course("c", "3", [[2, 35], [9, 40]]),
  ];
  assertEquals(lignes(findJourneys(probleme(runs))), ["1>2>3>"]);
  assertEquals(findJourneys(probleme(runs, { maxBuses: 2 })), []);
});

Deno.test("correspondance : 1 min au moins, serrée sous 3 min en direct et sous 5 min à l'horaire", () => {
  const essai = (depart: number, pupitre: string | null) => {
    const [j] = findJourneys(probleme([
      course("a", "1", [[0, 5], [1, 10]], pupitre),
      course("b", "2", [[1, depart], [9, 30]], pupitre),
    ]));
    return j?.tight ?? null;
  };
  assertEquals([10.5, 12, 14, 16].map((d) => essai(d, null)), [
    null,
    true,
    true,
    false,
  ]);
  assertEquals([10.5, 12, 14].map((d) => essai(d, "7")), [null, true, false]);
});

Deno.test("plus d'une heure entre deux bus : seulement s'il n'y a rien d'autre", () => {
  const attente = [
    course("a", "1", [[0, 5], [1, 10]]),
    course("b", "2", [[1, 80], [9, 90]]),
  ];
  assertEquals(lignes(findJourneys(probleme(attente))), ["1>2>"]);
  const direct = course("c", "3", [[0, 85], [9, 95]]);
  assertEquals(lignes(findJourneys(probleme([...attente, direct]))), ["3>"]);
});

Deno.test("tard le soir : le premier bus est proposé même s'il part dans plus de 6 h", () => {
  const nuit = 8 * 60;
  const runs = [
    course("a", "3", [[0, nuit + 20], [9, nuit + 40]]),
    course("b", "1", [[0, nuit + 5], [1, nuit + 10]]),
    course("c", "2", [[1, nuit + 20], [9, nuit + 39.5]]),
  ];
  assertEquals(lignes(findJourneys(probleme(runs))), ["3>"]);
});

Deno.test("correspondance à pied : le temps de marche compte, la marche totale aussi", () => {
  const foot: [number, number][][] = Array.from({ length: 10 }, () => []);
  foot[1] = [[2, 4 * MIN]];
  const js = (depart: number) =>
    findJourneys(probleme([
      course("a", "1", [[0, 5], [1, 10]]),
      course("b", "2", [[2, depart], [9, 30]]),
    ], { net: { foot, docks: [], ride: [] } }));
  assertEquals(js(14), []);
  assertEquals(js(15).map((j) => j.walk), [9 * MIN]);
});

Deno.test("arriver à : le dernier trajet qui arrive à temps, jamais après", () => {
  const runs = [0, 10, 20, 30].map((m) =>
    course(`${m}`, "1", [[0, m + 5], [9, m + 15]])
  );
  const js = findJourneys(probleme(runs, { at: at(39), arriveBy: true }));
  assertEquals(js.map(minutes), [[21, 38], [11, 28], [1, 18]]);
});

Deno.test("arriver à : partir tout de suite reste proposé, de justesse", () => {
  const p = { at: at(20), arriveBy: true, earliest: T0 };
  const js = (depart: number) =>
    findJourneys(probleme([course("a", "1", [[0, depart], [9, 15]])], p));
  assertEquals(js(3.5).map((j) => [...minutes(j), j.tight]), [[0, 18, true]]);
  assertEquals(js(2.5), []); // moins d'une minute à l'arrêt
});

Deno.test("arriver à : même correspondance qu'en partant, dans l'ordre", () => {
  const runs = [
    course("a", "1", [[0, 5], [1, 10]]),
    course("b", "2", [[1, 11], [9, 20]]),
  ];
  const [j] = findJourneys(probleme(runs, { at: at(60), arriveBy: true }));
  assertEquals(j.steps.map((s) => [s.kind, (s.start - T0) / MIN]), [
    ["walk", 1],
    ["bus", 5],
    ["bus", 11],
    ["walk", 20],
  ]);
});

// Deux stations : 0 près du départ, 1 près de l'arrêt 4 ; 10 min de vélo entre elles.
const VELO: Partial<Problem> = {
  velo: true,
  from: { stops: [], stations: [[0, MIN]] },
  net: {
    foot: Array.from({ length: 10 }, () => []),
    docks: [[], [[4, MIN]]],
    ride: [[Infinity, 10 * MIN], [10 * MIN, Infinity]],
  },
};
const versArrivee = [course("a", "1", [[4, 20], [9, 30]])];

Deno.test("vélo puis bus, dans les deux sens de recherche", () => {
  for (const sens of [{}, { at: at(60), arriveBy: true }]) {
    const [j] = findJourneys(probleme(versArrivee, { ...VELO, ...sens }));
    assertEquals(j.steps.map((s) => s.kind), [
      "walk",
      "bike",
      "walk",
      "bus",
      "walk",
    ]);
    assertEquals(minutes(j), [6, 33]);
    assertEquals(j.bike, 10 * MIN);
  }
});

Deno.test("vélo : ni station vide au départ, ni station pleine à l'arrivée, aux heures où l'on y est", () => {
  for (const sens of [{}, { at: at(60), arriveBy: true }]) {
    const essai = (p: Partial<Problem>) =>
      findJourneys(probleme(versArrivee, { ...VELO, ...sens, ...p })).length;
    // Vélo pris à 7 min et rendu à 17, au plus tard une minute après.
    assertEquals(essai({ bikes: (s, t) => s === 0 && t <= at(8) }), 1);
    assertEquals(essai({ bikes: (_, t) => t >= at(9) }), 0);
    assertEquals(essai({ places: (s, t) => s === 1 && t <= at(18) }), 1);
    assertEquals(essai({ places: (_, t) => t >= at(19) }), 0);
    assertEquals(essai({ bikes: (s) => s !== 0 }), 0);
    assertEquals(essai({ places: (s) => s !== 1 }), 0);
  }
});

Deno.test("vélo seul et vélo personnel : sans bus", () => {
  const js = findJourneys(probleme([], {
    ...VELO,
    to: { stops: [], stations: [[1, 2 * MIN]] },
    own: 9 * MIN,
    walk: 40 * MIN,
    pied: true,
  }));
  assertEquals(js.map((j) => [j.key, ...minutes(j)]), [
    ["monvelo|", 0, 9],
    ["velo@0-1|", 0, 13],
    ["pied", 0, 40],
  ]);
});

Deno.test("un bus qui fait marcher plus que d'y aller à pied n'est pas proposé ; tout près, on propose la marche", () => {
  const js = findJourneys(
    probleme([course("a", "1", [[0, 10], [9, 12]])], { walk: 4 * MIN }),
  );
  assertEquals(js.map((j) => j.key), ["pied"]);
});

Deno.test("plusieurs lignes : chacune est proposée, même moins bonne", () => {
  const js = findJourneys(probleme([
    course("a", "1", [[0, 10], [9, 20]]),
    course("b", "2", [[0, 11], [9, 26]]),
    course("c", "3", [[0, 9], [9, 29]]),
  ]));
  assertEquals(new Set(lignes(js)), new Set(["1>", "2>"])); // la 3 part avant et arrive après
});

Deno.test("même bus d'arrivée : on part par le dernier qui le permet ; un long détour pour marcher un peu moins est écarté", () => {
  const suite = course("c", "2", [[1, 40], [9, 50]]);
  const js = findJourneys(probleme([
    course("a", "1", [[0, 5], [1, 10]]),
    course("b", "1", [[0, 15], [1, 20]]),
    suite,
  ]));
  assertEquals(js.map(minutes), [[11, 53]]);
  const loin: Partial<Problem> = {
    to: { stops: [[9, 13 * MIN], [8, 7 * MIN]], stations: [] },
  };
  const detour = [
    course("a", "1", [[0, 5], [9, 20]]),
    course("b", "2", [[9, 70], [8, 80]]),
  ];
  assertEquals(lignes(findJourneys(probleme(detour, loin))), ["1>"]);
});

Deno.test("nextRun : le prochain bus du même arrêt au même arrêt", () => {
  const runs = [
    course("a", "1", [[0, 10], [5, 15]]),
    course("b", "2", [[5, 12], [0, 18]]), // sens inverse
    course("c", "3", [[0, 25], [5, 30]]),
    course("d", "1", [[0, 20], [5, 26]]),
  ];
  const next = nextRun(runs, { kind: "bus", run: runs[0], i: 0, j: 1 });
  assertEquals([next?.run.trip.id, next?.at], ["d", at(20)]);
});

Deno.test("withLive : retard des voisins aux arrêts sans code, arrêts passés retirés", () => {
  const run = course("a", "1", [[0, 0], [1, 5], [2, 10], [3, 15], [4, 20]]);
  const codes = ["a", "b", null, "d", null];
  const live = (etas: [string, number][], now = 6) =>
    withLive(
      run,
      { id: "a", midnight: 0, pupitre: "7", etas },
      codes,
      at(now),
    );
  const retards = (r: Run) => r.dep.map((t, i) => (t - run.dep[i]) / MIN);
  // b déjà passé ; c entre les deux, d'après l'heure estimée ; e garde le retard de d.
  assertEquals(retards(live([["d", at(18)]])), [NaN, NaN, 3, 3, 3]);
  assertEquals(retards(live([["d", at(18)]], 14)), [NaN, NaN, NaN, 3, 3]);
  assertEquals(retards(live([["b", at(6)], ["d", at(18)]])), [NaN, 1, 2, 3, 3]);
  assertEquals(live([["z", at(18)]]), run);
  // Trajet partagé, déjà commencé : les arrêts passés gardent une heure.
  const live2 = { id: "a", midnight: 0, pupitre: "7", etas: [["d", at(18)]] };
  assertEquals(
    retards(withLive(run, live2 as Live, codes, at(14), true)),
    [3, 3, 3, 3, 3],
  );
});

Deno.test("etasAhead : au terminus l'heure de départ, en route les arrêts devant, rien pour une course déjà finie", () => {
  const stops = [0, 500, 900].map((along, i) => ({ code: "abc"[i], along }));
  const bus = (along: number) => ({ shape: { stops } as Shape, along });
  const trip = {
    midnight: T0,
    gtfs: { dep: 10 * 60 },
    times: new Map([["b", { arr: at(12), dep: at(12), first: false }]]),
  } as unknown as Trip;
  const essai = (along: number, now: number, retard: number, sure = true) =>
    etasAhead(trip, sure, bus(along), at(now), (k) => at(10 + 2 * k + retard))
      .map(([code, t]) => [code, (t - T0) / MIN]);
  assertEquals(essai(2, 5, -5), [["a", 10]]); // attend, 2 m après l'arrêt
  assertEquals(essai(300, 9, -1), [["b", 11], ["c", 13]]); // parti en avance
  assertEquals(essai(2, 11, 1), [["b", 13], ["c", 15]]);
  assertEquals(essai(2, 40, 29), [["b", 41], ["c", 43]]);
  assertEquals(essai(2, 40, 29, false), []);
});

Deno.test("un bus en retard fait rater la correspondance prévue à l'horaire", () => {
  const a = course("a", "1", [[0, 5], [1, 10]]);
  const suite = [
    course("b", "2", [[1, 16], [9, 25]]),
    course("c", "2", [[1, 30], [9, 40]]),
  ];
  assertEquals(minutes(findJourneys(probleme([a, ...suite]))[0]), [1, 28]);
  const tard = withLive(
    a,
    {
      id: "a",
      midnight: 0,
      pupitre: "7",
      etas: [["x", at(12)], ["y", at(17)]],
    },
    ["x", "y"],
    T0,
  );
  assertEquals(minutes(findJourneys(probleme([tard, ...suite]))[0]), [8, 43]);
});

Deno.test("runsBetween : courses des jours concernés, même celles d'après minuit", () => {
  const trip = (id: string, debut: number): GtfsTrip => ({
    id,
    ligne: "1",
    trace: "",
    seq: Int32Array.from([0, debut, debut, 1, debut + 600, debut + 600]),
    service: "S",
    times: new Map(),
    shape_id: "",
    course: "B",
    dep: debut,
    end: debut + 600,
  });
  const tt: Timetable = {
    stops: [],
    trips: new Map(),
    blocks: [[trip("matin", 8 * 3600), trip("nuit", 25 * 3600)]],
    calendar: [],
    dates: ["20261221", "20261222"].map((date) => ({
      service_id: "S",
      date,
      exception_type: "1",
    })),
    active: new Map(),
  };
  const ids = (from: string, until: string, wheelchair = false) =>
    runsBetween(tt, Date.parse(from), Date.parse(until), wheelchair).map((
      r,
    ) => [
      r.trip.id,
      new Date(r.dep[0]).toISOString().slice(5, 16),
    ]);
  assertEquals(ids("2026-12-22T00:30:00+01:00", "2026-12-22T09:00:00+01:00"), [
    ["nuit", "12-22T00:00"],
    ["matin", "12-22T07:00"],
  ]);
  // En fauteuil : sans les courses dites non accessibles ; celles sans information restent.
  tt.blocks[0][1].accessible = false;
  assertEquals(
    ids("2026-12-22T00:30:00+01:00", "2026-12-22T09:00:00+01:00", true),
    [["matin", "12-22T07:00"]],
  );
});

/** La même course, dite accessible en fauteuil, non accessible, ou inconnue. */
const fauteuil = (run: Run, accessible: boolean | null): Run => ({
  ...run,
  trip: { ...run.trip, accessible },
});
const acces = (autres: Record<number, boolean | null> = {}) =>
  Array.from({ length: 10 }, (_, s) => s in autres ? autres[s] : true);

Deno.test("fauteuil : ni montée, ni descente, ni correspondance à un arrêt non accessible, mais le bus peut y passer", () => {
  const direct = fauteuil(course("a", "1", [[0, 10], [5, 15], [9, 20]]), true);
  const suite = [
    fauteuil(course("a", "1", [[0, 5], [1, 10]]), true),
    fauteuil(course("b", "2", [[1, 20], [9, 25]]), true),
  ];
  for (const sens of [{}, { at: at(60), arriveBy: true }]) {
    const essai = (runs: Run[], autres: Record<number, boolean>) =>
      lignes(findJourneys(
        probleme(runs, { ...sens, wheelchair: acces(autres) }),
      ));
    assertEquals(essai([direct], { 5: false }), ["1>"]);
    assertEquals(essai([direct], { 0: false }), []);
    assertEquals(essai([direct], { 9: false }), []);
    assertEquals(essai(suite, {}), ["1>2>"]);
    assertEquals(essai(suite, { 1: false }), []);
  }
});

Deno.test("fauteuil : un accès inconnu est gardé et signalé, après un trajet sûr comparable", () => {
  const essai = (sur: number, wheelchair?: Problem["wheelchair"]) =>
    findJourneys(probleme([
      fauteuil(course("a", "1", [[0, 10], [9, 20]]), null),
      fauteuil(course("b", "2", [[0, 10], [9, sur]]), true),
    ], { wheelchair })).map((j) => [j.lines, j.unsure]);
  assertEquals(essai(25, acces()), [["2>", 0], ["1>", 1]]);
  assertEquals(essai(35, acces()), [["1>", 1], ["2>", 0]]);
  assertEquals(essai(25), [["1>", 0]]); // sans l'option : la 2, plus lente, est inutile
  // Même course sûre, mais montée à un arrêt inconnu.
  const [j] = findJourneys(probleme(
    [fauteuil(course("b", "2", [[0, 10], [9, 25]]), true)],
    { wheelchair: acces({ 0: null }) },
  ));
  assertEquals(j.unsure, 1);
});

Deno.test("fauteuil : une marche non vérifiée ne remplace pas un trajet vérifié un peu plus lent", () => {
  const foot: [number, number][][] = Array.from({ length: 10 }, () => []);
  foot[1] = [[2, MIN], [3, 4 * MIN]];
  foot[2] = [[1, MIN]], foot[3] = [[1, 4 * MIN]];
  // Correspondance par l'arrêt 2, au pied d'un escalier, ou par le 3, plus loin.
  const runs = [
    course("a", "1", [[0, 5], [1, 10]]),
    course("b", "2", [[2, 20], [9, 30]]),
    course("c", "3", [[3, 20], [9, 33]]),
  ].map((run) => fauteuil(run, true));
  const essai = (p: Partial<Problem>) =>
    findJourneys(probleme(runs, {
      net: { foot, docks: [], ride: [] },
      wheelchair: acces(),
      ...p,
    })).map((j) => [j.lines, j.unsure]);
  const escalier = (...stops: number[]): Problem["unverified"] => (p) =>
    p.kind === "stop" && stops.includes(p.i);
  for (const sens of [{}, { at: at(60), arriveBy: true }]) {
    const [bon, douteux] = [["1>3>", 0], ["1>2>", 1]];
    assertEquals(essai({ ...sens, unverified: escalier(2) }), [bon, douteux]);
    // Aucun autre choix : le trajet reste proposé, signalé.
    const seul = { ...sens, unverified: escalier(2), runs: runs.slice(0, 2) };
    assertEquals(essai(seul), [douteux]);
  }
  // Changer sur place à cet arrêt ne demande aucune marche.
  const sur = course("d", "4", [[1, 12], [9, 25]]);
  assertEquals(
    essai({ runs: [runs[0], fauteuil(sur, true)], unverified: escalier(1) }),
    [["1>4>", 0]],
  );
});

Deno.test("fauteuil : départ non vérifié, les bus connus passent encore devant ; à pied aussi, c'est signalé", () => {
  const js = findJourneys(probleme([
    fauteuil(course("a", "1", [[0, 10], [9, 20]]), null),
    fauteuil(course("b", "2", [[0, 10], [9, 25]]), true),
  ], {
    wheelchair: acces(),
    unverified: (p) => p.kind === "from",
    walk: 50 * MIN,
    pied: true,
  }));
  assertEquals(js.map((j) => [j.lines, j.unsure]), [["2>", 1], ["1>", 2], [
    "",
    1,
  ]]);
});

Deno.test("ordre : 10 min de marche en moins passent avant 6 min de gagnées, dans les deux sens de recherche", () => {
  const partir = findJourneys(probleme([
    course("a", "1", [[0, 13], [9, 23]]),
    course("b", "2", [[1, 15], [9, 17]]),
  ], { from: { stops: [[0, 2 * MIN], [1, 12 * MIN]], stations: [] } }));
  assertEquals(partir.map((j) => [j.lines, ...minutes(j)]), [
    ["1>", 9, 26],
    ["2>", 1, 20],
  ]);
  const arriver = findJourneys(probleme([
    course("a", "1", [[0, 10], [9, 20]]),
    course("b", "2", [[0, 16], [8, 18]]),
  ], {
    to: { stops: [[9, 3 * MIN], [8, 13 * MIN]], stations: [] },
    at: at(60),
    arriveBy: true,
  }));
  assertEquals(arriver.map((j) => [j.lines, ...minutes(j)]), [
    ["1>", 6, 23],
    ["2>", 12, 31],
  ]);
});

Deno.test("ordre : un bus qui part quand on serait déjà arrivé à pied passe après la marche", () => {
  const essai = (depart: number, p: Partial<Problem> = {}) =>
    findJourneys(probleme(
      [course("a", "1", [[0, depart], [9, depart + 10]])],
      { walk: 50 * MIN, pied: true, ...p },
    )).map((j) => j.key.split("|")[0]).map((k) => k === "pied" ? k : "bus");
  assertEquals(essai(50), ["bus", "pied"]); // départ à 46 min
  assertEquals(essai(60), ["pied", "bus"]);
  // « Arriver à » 9 h : à pied, on part à 8 h 10.
  const arriver = { at: at(60), arriveBy: true };
  assertEquals(essai(0, arriver), ["bus", "pied"]); // arrivée à 13 min
  assertEquals(essai(-6, arriver), ["pied", "bus"]);
});

Deno.test("ordre : une longue marche passe après les bus suivants ; seul un vélo Optymo compte comme un bus", () => {
  const bus = [10, 25, 40].map((m) =>
    course(`${m}`, "1", [[0, m], [9, m + 12]])
  );
  const js = findJourneys(probleme(bus, { walk: 75 * MIN, pied: true }));
  assertEquals(js.map((j) => j.lines), ["1>", "1>", "1>", ""]);
  // Bus : arrivée à 13 min, avec 5 min de marche. Le vélo Optymo arrive 2 min après avec autant de marche ; le vélo personnel, 9 min
  // après sans marcher : lui ne compte pas comme un bus.
  const stops = {
    from: { stops: [[0, 2 * MIN]], stations: [[0, MIN]] },
    to: { stops: [[9, 3 * MIN]], stations: [[1, 4 * MIN]] },
  } as Partial<Problem>;
  const essai = (p: Partial<Problem>) =>
    lignes(findJourneys(
      probleme([course("a", "1", [[0, 4], [9, 10]])], { ...p, ...stops }),
    ));
  assertEquals(essai(VELO), ["1>", "bike>"]);
  assertEquals(essai({ own: 22 * MIN }), ["own>", "1>"]);
});

Deno.test("un bus de plus pour 5 min de marche en moins et une arrivée plus tardive : pas proposé", () => {
  const js = findJourneys(probleme([
    course("a", "1", [[0, 10], [8, 20]]),
    course("b", "2", [[8, 25], [9, 27]]),
  ], { to: { stops: [[8, 7.5 * MIN], [9, 2.5 * MIN]], stations: [] } }));
  assertEquals(lignes(js), ["1>"]);
});

Deno.test("fauteuil : 6 min de rue en plus ne font pas passer un accès inconnu devant un trajet sûr", () => {
  const js = findJourneys(probleme([
    fauteuil(course("a", "1", [[0, 10], [9, 20]]), null),
    fauteuil(course("b", "2", [[1, 10], [9, 20]]), true),
  ], {
    from: { stops: [[0, 2 * MIN], [1, 8 * MIN]], stations: [] },
    wheelchair: acces(),
  }));
  assertEquals(js.map((j) => [j.lines, j.unsure]), [["2>", 0], ["1>", 1]]);
});

const NOMS: Names = {
  stops: Array.from({ length: 10 }, (_, i) => `Arrêt ${i}`),
  stations: ["st_0", "st_1", "st_2"],
};
const refait = (key: string, p: Problem, noms = NOMS) => remake(key, p, noms);
const correspondance = () => {
  const a = course("a", "1", [[0, 10], [1, 20]]);
  const b = course("b", "2", [[1, 24], [9, 30]]);
  const p = probleme([a, b]);
  const [j] = findJourneys(p);
  return { a, b, p, j, key: keyOf(j, NOMS) };
};
const retarde = (run: Run, m: number) => ({
  ...run,
  arr: run.arr.map((t) => t + m * MIN),
  dep: run.dep.map((t) => t + m * MIN),
});

Deno.test("lien partagé : le même trajet, même commencé, moins bon ou devenu impossible", () => {
  const { a, b, p, j, key } = correspondance();
  assert(KEY_RE.test(key), key);
  // Deux heures après, avec un bus direct bien meilleur.
  const plus = course("c", "3", [[0, 121], [9, 122]]);
  assertEquals(refait(key, { ...p, at: at(120), runs: [plus, a, b] }), j);
  // Premier bus en retard de 2 min : on part 2 min plus tard ; de 8 min : la correspondance est ratée, et cela se voit.
  const essai = (m: number) => refait(key, { ...p, runs: [retarde(a, m), b] })!;
  assertEquals(essai(2).start - j.start, 2 * MIN);
  const direct = findJourneys({ ...p, runs: [retarde(a, 1 / 7), b] })[0];
  assert(KEY_RE.test(keyOf(direct, NOMS)), "fractions de ms");
  assertEquals(
    essai(8).steps.flatMap((s) => s.kind === "bus" ? s.margin / MIN : []),
    [2, -4],
  );
  assertEquals(refait(key, { ...p, runs: [a] }), null); // course disparue
});

Deno.test("lien partagé : coupé, il donne un autre trajet, que son identifiant trahit", () => {
  const { a, p, j, key } = correspondance();
  // `a` va aussi à l'arrivée à pied : la clé sans son second bus se refait.
  const q = probleme(p.runs, {
    to: { stops: [[1, MIN], [9, 3 * MIN]], stations: [] },
  });
  const coupe = refait(key.slice(0, key.lastIndexOf("~")), q)!;
  assertEquals(coupe.lines, `${a.trip.ligne}>`);
  assert(idOf(coupe, NOMS) !== idOf(j, NOMS));
});

Deno.test("lien partagé : arrêts changés sous le même numéro de course", () => {
  const { a, b, p, key } = correspondance();
  // Un arrêt ajouté en tête décale les rangs ; un simple changement d'heure ne gêne pas.
  const decale = course("a", "1", [[5, 5], [0, 10], [1, 20]]);
  assertEquals(refait(key, { ...p, runs: [decale, b] }), null);
  assert(refait(key, { ...p, runs: [retarde(a, 1), b] }));
  // Les rangs des arrêts dans le GTFS, eux, peuvent changer.
  const stops = [...NOMS.stops].reverse(), inverse = (s: number) => 9 - s;
  const neuf = (r: Run) => ({ ...r, stops: r.stops.map(inverse) });
  const q = probleme([neuf(a), neuf(b)], {
    from: { stops: [[9, 2 * MIN]], stations: [] },
    to: { stops: [[0, 3 * MIN]], stations: [] },
  });
  assert(refait(key, q, { ...NOMS, stops }));
});

Deno.test("lien partagé : en fauteuil, ni arrêt ni course non accessibles, l'inconnu reste signalé", () => {
  const { a, b, p, key } = correspondance();
  const essai = (arret: boolean | null, bus: boolean | null) =>
    refait(key, {
      ...p,
      runs: [fauteuil(a, bus), fauteuil(b, true)],
      wheelchair: Array.from({ length: 10 }, (_, i) => i === 1 ? arret : true),
    })?.unsure ?? null;
  assertEquals(essai(true, true), 0);
  assertEquals([essai(null, true), essai(true, null)], [1, 1]);
  assertEquals([essai(false, true), essai(true, false)], [null, null]);
});

Deno.test("lien partagé : une clé forgée ne dépasse pas ce qu'une recherche propose", () => {
  const { p, key } = correspondance();
  const [debut, ...bus] = key.split("~");
  const velo: Partial<Problem> = {
    velo: true,
    own: 5 * MIN,
    from: { stops: [[0, 2 * MIN]], stations: [[0, MIN]] },
    to: { stops: [[9, 3 * MIN]], stations: [[1, MIN]] },
    net: {
      foot: p.net.foot,
      docks: [[], []],
      ride: [[Infinity, 5 * MIN], [5 * MIN, Infinity]],
    },
  };
  const essai = (rides: string[], q: Partial<Problem> = {}) =>
    refait([debut, ...rides].join("~"), { ...p, ...q });
  const [v1, v2] = ["velo.st_0.st_1", "velo.st_1.st_0"];
  assert(essai([v1], velo) && essai(["monvelo"], velo) && essai(bus));
  assertEquals(essai(bus, { maxBuses: 1 }), null);
  assertEquals(essai(bus, { bus: false }), null);
  assertEquals(essai([v1], { ...velo, velo: false }), null);
  assertEquals(essai([v1, v2, v1], velo), null);
  assertEquals(essai(["monvelo", ...bus], velo), null);
  assertEquals(essai(["monvelo"]), null);
  assertEquals(essai([]), null); // à pied : trop loin
  // De l'arrêt 9 à l'arrêt 0 : la recherche n'y marche pas.
  assertEquals(essai([...bus, bus[0]]), null);
  for (const r of ["a.0.7.zz", "a.1.0.zz", "a.0.1", "a", "velo.st_0.st_9"]) {
    assertEquals(essai([r], velo), null, r);
  }
  assert(!KEY_RE.test([debut, ...Array(7).fill("a.0.1.zzzz")].join("~")));
});

Deno.test("lien partagé : à vélo ou à pied, l'heure de départ reste celle du partage", () => {
  const p = probleme([], {
    bus: false,
    velo: true,
    pied: true,
    walk: 40 * MIN,
    own: 12 * MIN,
    from: { stops: [], stations: [[0, 2 * MIN]] },
    to: { stops: [], stations: [[1, 3 * MIN]] },
    net: {
      foot: [],
      docks: [[], []],
      ride: [[Infinity, 9 * MIN], [9 * MIN, Infinity]],
    },
  });
  const js = findJourneys(p);
  assertEquals(js.map((j) => j.key).sort(), ["monvelo|", "pied", "velo@0-1|"]);
  for (const j of js) {
    // Deux heures plus tard, la station est vide.
    const apres = { ...p, at: at(120), bikes: () => false };
    assertEquals(refait(keyOf(j, NOMS), apres), j);
  }
  // Une station retirée décale les rangs, pas l'identifiant.
  const j = js.find((j) => j.lines === "bike>")!;
  const decale = findJourneys({
    ...p,
    from: { stops: [], stations: [[1, 2 * MIN]] },
    to: { stops: [], stations: [[2, 3 * MIN]] },
    net: {
      foot: [],
      docks: [[], [], []],
      ride: [0, 1, 2].map((a) =>
        [0, 1, 2].map((b) => a && b && a !== b ? 9 * MIN : Infinity)
      ),
    },
  }).find((j) => j.lines === "bike>")!;
  const noms = { ...NOMS, stations: ["st_9", "st_0", "st_1"] };
  assert(decale.key !== j.key);
  assertEquals(idOf(decale, noms), idOf(j, NOMS));
});

Deno.test("lien partagé : vélo puis bus, partir tout de suite tant que le bus n'est pas raté", () => {
  const bus = course("a", "1", [[2, 40], [9, 50]]);
  const p = probleme([bus], {
    velo: true,
    from: { stops: [], stations: [[0, 2 * MIN]] },
    net: {
      foot: Array.from({ length: 10 }, () => []),
      docks: [[], [[2, MIN]]],
      ride: [[Infinity, 9 * MIN], [9 * MIN, Infinity]],
    },
    bikes: (_, t) => t < at(5), // la station se vide
  });
  const [j] = findJourneys(p), key = keyOf(j, NOMS);
  assertEquals(minutes(j)[0], 0);
  for (const bikes of [() => true, () => false]) {
    assertEquals(refait(key, { ...p, at: at(120), bikes }), j);
  }
  // Bus en avance, impossible en partant à cette heure-là : on dit quand il aurait fallu partir.
  const tot = refait(key, { ...p, runs: [retarde(bus, -29)] })!;
  assertEquals(minutes(tot)[0], -3);
});

/** Générateur reproductible (mulberry32). */
function hasard(seed: number) {
  return () => {
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/** Toutes les suites d'au plus `max` bus, une à une : la plus tôt arrivée, sans aucun raccourci. */
function exhaustif(p: Problem) {
  const goal = new Map(p.to.stops);
  let best = Infinity;
  // Un arrêt au lieu même du départ ou de l'arrivée (0 ms) ne demande aucune marche.
  const marche = (stop: number, ms: number) =>
    !ms || !p.unverified?.({ kind: "stop", i: stop });
  const visit = (stop: number, t: number, buses: number) => {
    if (buses === p.maxBuses) return;
    if (p.wheelchair?.[stop] === false) return;
    for (const r of p.runs) {
      for (let i = 0; i < r.stops.length; i++) {
        if (r.stops[i] !== stop || t + MIN > r.dep[i]) continue;
        for (let k = i + 1; k < r.stops.length; k++) {
          const s = r.stops[k], here = r.arr[k];
          if (here >= best) break;
          if (p.wheelchair?.[s] === false) continue;
          if (goal.has(s) && marche(s, goal.get(s)!)) {
            best = Math.min(best, here + goal.get(s)!);
          }
          visit(s, here, buses + 1);
          for (const [to, ms] of p.net.foot[s]) {
            if (marche(s, ms) && marche(to, ms)) {
              visit(to, here + ms, buses + 1);
            }
          }
        }
      }
    }
  };
  for (const [s, ms] of p.from.stops) if (marche(s, ms)) visit(s, p.at + ms, 0);
  return best;
}

for (const enFauteuil of [false, true]) {
  Deno.test(
    `au hasard${
      enFauteuil ? ", en fauteuil" : ""
    } : la première arrivée est celle d'une recherche exhaustive, dans les deux sens`,
    () => comparer(enFauteuil),
  );
}
function comparer(enFauteuil: boolean) {
  let trouves = 0, detours = 0;
  for (let seed = 1; seed <= (enFauteuil ? 1500 : 150); seed++) {
    const r = hasard(seed), n = (max: number) => Math.floor(r() * max);
    const foot: [number, number][][] = Array.from({ length: 10 }, () => []);
    for (let k = 0; k < 4; k++) {
      const a = n(10), b = n(10), ms = (1 + n(6)) * MIN;
      if (a !== b) foot[a].push([b, ms]), foot[b].push([a, ms]);
    }
    const runs = Array.from({ length: enFauteuil ? 16 : 9 }, (_, i) => {
      let m = n(50);
      const stops = [...Array(10).keys()].sort(() => r() - 0.5).slice(0, 4);
      return course(
        `${i}`,
        `${n(4)}`,
        stops.map((s): [number, number] => [s, m += 1 + n(6)]),
      );
    });
    const p = probleme(runs, {
      net: { foot, docks: [], ride: [] },
      from: { stops: [[0, n(5) * MIN], [1, n(5) * MIN]], stations: [] },
      to: { stops: [[8, n(5) * MIN], [9, n(5) * MIN]], stations: [] },
    });
    if (enFauteuil) {
      const tire = () => [true, true, true, true, null, false][n(6)];
      p.wheelchair = Array.from({ length: 10 }, tire);
      const escaliers = Array.from({ length: 10 }, () => !n(6));
      p.unverified = ({ kind, i }) => kind === "stop" && escaliers[i];
      p.runs = runs.map((run) => fauteuil(run, tire()));
      // Les courses non accessibles sont retirées avant la recherche (`runsBetween`).
      p.runs = p.runs.filter((run) => run.trip.accessible !== false);
    }
    const but = exhaustif({ ...p, unverified: undefined });
    const js = findJourneys(p);
    for (const j of js) {
      assertEquals(refait(keyOf(j, NOMS), p), j, `tirage ${seed}, partagé`);
    }
    // Une minute de plus au pire : la même ligne avec moins de marche passe devant (`beaten`).
    const ecart = Math.min(...js.map((j) => j.end)) - but;
    assert(
      but === Infinity ? !js.length : ecart >= 0 && ecart <= MIN,
      `tirage ${seed} : ${ecart / MIN} min`,
    );
    if (enFauteuil) { // le premier trajet entièrement sûr est proposé aussi
      const sur = exhaustif({
        ...p,
        runs: p.runs.filter((run) => run.trip.accessible),
        wheelchair: p.wheelchair!.map((a) => a === true),
      });
      const fin = Math.min(...js.filter((j) => !j.unsure).map((j) => j.end));
      assert(
        sur === Infinity ? fin === sur : fin >= sur && fin - sur <= MIN,
        `tirage ${seed}, trajet sûr`,
      );
      if (sur < Infinity && sur > but) detours++;
    }
    if (but === Infinity) continue;
    trouves++;
    // Dans l'autre sens : il faut un trajet qui arrive à cette heure-là, et aucun à la minute d'avant.
    const vers = (t: number) => findJourneys({ ...p, at: t, arriveBy: true });
    for (const j of vers(but)) {
      assertEquals(refait(keyOf(j, NOMS), p), j, `tirage ${seed}, partagé`);
    }
    assert(vers(but).some((j) => j.end <= but), `tirage ${seed}, arriver à`);
    assertEquals(
      vers(but - 1).filter((j) => j.start >= p.at),
      [],
      `tirage ${seed}, avant`,
    );
  }
  assert(
    trouves > 60 && (!enFauteuil || detours > 10),
    `${trouves}, ${detours}`,
  );
}

Deno.test("vélo : le rendre loin de l'arrivée n'est pas proposé si une station plus proche fait arriver plus tôt", () => {
  // Station 1 : 6 min de vélo puis 15 de marche. Station 2, au-delà de l'arrivée : 10 min de vélo puis 2 de marche.
  const js = findJourneys(probleme([], {
    net: {
      foot: [],
      docks: [[], [], []],
      ride: [
        [Infinity, 6 * MIN, 10 * MIN],
        [Infinity, Infinity, Infinity],
        [Infinity, Infinity, Infinity],
      ],
    },
    from: { stops: [], stations: [[0, 3 * MIN]] },
    to: { stops: [], stations: [[1, 15 * MIN], [2, 2 * MIN]] },
    bus: false,
    velo: true,
  }));
  assertEquals(js.map((j) => j.key), ["velo@0-2|"]);
});
