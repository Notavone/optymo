import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import {
  alignInOrder,
  announcementForStill,
  announcementsOf,
  blendWithOptymo,
  matchSnapshot,
  stillDelay,
  withOptymo,
} from "./accuracy.ts";
import { summarize } from "./backtest.ts";
import { listDefects, reportDefect, voteDefect } from "./bikeDefects.ts";
import { openDb } from "./db.ts";
import {
  alongAfter,
  detectArrivals,
  isRepeat,
  movingOn,
  positionTime,
  prunePassages,
  type Shape,
  stopPosition,
  waitingAt,
} from "./collector.ts";
import { horodateToIso, parseBikeStation, parsePassages } from "./optymo.ts";
import { passesOnPath } from "./geoUtils.ts";
import { forecastBikes, profileAt, trainBikeModel } from "./bikePredictor.ts";
import {
  emptyModel,
  predict,
  segmentTime,
  slotOf,
  stillStopIndex,
  timeline,
  trainModel,
} from "./predictor.ts";
import { detectDisruptions } from "./external.ts";
import { findTrip, type Timetable } from "./timetable.ts";

// Extrait réel de siv.optymo.fr/passage.php?ar=degaulle&type=2
const HTML = `<h1 class='txtCenter'>Arrêt De Gaulle</h1>
<div class="global"><div class="f1"><span class="cartouche reg ligne_5">5</span></div><div class="f2"><b>Bois Joli</b></div><div class="f3">A l'approche</div></div>
<div class="global"><div class="f1"><span class="cartouche reg ligne_5">5</span></div><div class="f2"><b>Chaume</b></div><div class="f3">7 min</div></div>
<div class="globalnob"><div class="f1"><span class="cartouche reg ligne_5">5</span></div><div class="f2"><b>Prés D'aumont</b></div><div class="f3">11:08</div></div>`;

Deno.test("parsePassages lit lignes, destinations et heures", () => {
  const now = Temporal.Instant.from("2026-12-21T09:42:00Z"); // 10:42 à Paris
  const p = parsePassages(HTML, now);
  assertEquals(p.map((x) => [x.ligne, x.destination, x.raw]), [
    ["5", "Bois Joli", "A l'approche"],
    ["5", "Chaume", "7 min"],
    ["5", "Prés D'aumont", "11:08"],
  ]);
  assertEquals(p.map((x) => x.eta_at), [
    "2026-12-21T09:42:00.000Z",
    "2026-12-21T09:49:00.000Z",
    "2026-12-21T10:08:00.000Z",
  ]);
});

Deno.test("horodateToIso convertit l'heure de Paris", () => {
  assertEquals(horodateToIso("21/12/2026 10:41"), "2026-12-21T09:41:00.000Z");
  assertEquals(horodateToIso("01/07/2026 10:41"), "2026-07-01T08:41:00.000Z"); // heure d'été
});

// Tracé droit vers le nord, ~1,1 km ; arrêts à 333 m et 778 m.
const shape: Shape = {
  shape_id: "S",
  ligne: "1",
  path: [{ lat: 47.63, lng: 6.85 }, { lat: 47.64, lng: 6.85 }],
  stops: [{ code: "a", along: 333.6 }, { code: "b", along: 778.4 }],
  ends: ["A", "B"],
};
const at = (lat: number, t: number) => ({
  lat,
  lng: 6.85,
  t: Date.parse("2026-12-21T09:00:00Z") + t * 1000,
});

Deno.test("detectArrivals interpole le passage aux arrêts franchis", () => {
  const found = detectArrivals([shape], at(47.632, 0), at(47.636, 60), "");
  assertEquals(found.map((f) => f.stop_code), ["a"]);
  // 47.632 -> 222 m, 47.636 -> 667 m : l'arrêt à 333,6 m est franchi au quart du trajet
  assertAlmostEquals(Date.parse(found[0].arrived_at) - at(0, 0).t, 15_000, 500);
});

Deno.test("positionTime : heure de collecte moins 30 s, sans sortir de la minute annoncée", () => {
  const t = (s: string) => Date.parse(`2026-12-21T10:${s}Z`);
  assertEquals(positionTime(t("00:00"), t("00:50")), t("00:20"));
  assertEquals(positionTime(t("00:00"), t("00:10")), t("00:00"));
  assertEquals(positionTime(t("00:00"), t("02:10")), t("00:59.999"));
});

Deno.test("isRepeat : garde les deux positions d'une minute, et une par minute à l'arrêt", () => {
  const at = (s: string) => Date.parse(`2026-12-21T10:${s}Z`);
  const p = (s: string, fetched: string, lat = 47.63) => ({
    lat,
    lng: 6.85,
    t: at(s),
    fetched: at(fetched),
  });
  const prev = p("00:10", "00:40");
  assert(isRepeat(prev, p("00:40", "01:10"))); // 30 s : simple feu rouge
  assert(isRepeat(prev, p("01:00", "01:10"))); // 30 s aussi, malgré 50 s entre les heures estimées
  assert(isRepeat(prev, p("00:59.999", "03:10"))); // même minute : flux figé
  assert(!isRepeat(prev, p("01:10", "01:40"))); // attend vraiment
  assert(!isRepeat(prev, p("00:40", "01:10", 47.64))); // a bougé
});

Deno.test("detectArrivals ignore le sens inverse et les trous > 3 min", () => {
  assertEquals(detectArrivals([shape], at(47.636, 0), at(47.632, 60), ""), []);
  assertEquals(detectArrivals([shape], at(47.632, 0), at(47.636, 181), ""), []);
});

Deno.test("matchSnapshot saute un bus non annoncé et n'utilise chaque arrivée qu'une fois", () => {
  const m = (min: number) => min * 60_000;
  // Cas réel (Colmar) : annonce à 9 min, un bus non annoncé passe à 2,5 min, le bus annoncé à 8,5 min.
  assertEquals(matchSnapshot([m(9)], [m(2.5), m(8.5)]), [m(8.5)]);
  // Deux annonces proches : chaque arrivée ne sert qu'une fois.
  assertEquals(matchSnapshot([m(3), m(4)], [m(3), m(12)]), [m(3), m(12)]);
  // Une seule arrivée : la 2e annonce reste sans correspondance ; au-delà de 30 min, aucune.
  assertEquals(matchSnapshot([m(3), m(9)], [m(3)]), [m(3), null]);
  assertEquals(matchSnapshot([m(3)], [m(40)]), [null]);
  // Global plutôt que glouton : 5,5 est plus près de 5 que 4, mais le prendre laisserait 6 sans passage.
  assertEquals(matchSnapshot([m(5), m(6)], [m(4), m(5.5)]), [m(4), m(5.5)]);
});

// Ligne fictive : arrêts a (0 m), b (500 m), c (1000 m).
const line: Shape = {
  shape_id: "L",
  ligne: "9",
  path: [],
  stops: [{ code: "a", along: 0 }, { code: "b", along: 500 }, {
    code: "c",
    along: 1000,
  }],
  ends: ["A", "C"],
};
const T0 = Date.parse("2026-12-21T08:00:00Z"); // lundi 9 h à Paris
const trip = (pupitre: string, start: number, ab: number, bc: number) => [
  { pupitre, course: "C", shape_id: "L", stop_code: "a", t: start },
  { pupitre, course: "C", shape_id: "L", stop_code: "b", t: start + ab },
  { pupitre, course: "C", shape_id: "L", stop_code: "c", t: start + ab + bc },
];

Deno.test("trainModel apprend les médianes par segment et par créneau", () => {
  const m = trainModel([
    ...trip("1", T0, 60_000, 120_000),
    ...trip("2", T0, 80_000, 120_000),
    ...trip("3", T0, 70_000, 120_000),
  ], new Map([["L", line]]));
  assertEquals(m.trainedOn, 6);
  assertEquals(m.seg.get("a|b"), { median: 70_000, n: 3 });
  assertEquals(m.segSlot.get(`b|c|${slotOf(T0)}`), { median: 120_000, n: 3 });
  assertEquals(slotOf(T0), "sem|09");
});

Deno.test("trainModel ignore les arrêts non consécutifs, les autres courses et les vitesses impossibles", () => {
  const m = trainModel([
    { pupitre: "1", course: "C", shape_id: "L", stop_code: "a", t: T0 },
    {
      pupitre: "1",
      course: "C",
      shape_id: "L",
      stop_code: "c",
      t: T0 + 60_000,
    }, // saute b
    {
      pupitre: "1",
      course: "D",
      shape_id: "L",
      stop_code: "c",
      t: T0 + 90_000,
    },
    { pupitre: "2", course: "C", shape_id: "L", stop_code: "a", t: T0 },
    {
      pupitre: "2",
      course: "C",
      shape_id: "L",
      stop_code: "b",
      t: T0 + 10_000,
    }, // 180 km/h
  ], new Map([["L", line]]));
  assertEquals(m.trainedOn, 0);
});

Deno.test("predict additionne le reste du segment en cours et les segments suivants", () => {
  // Trajets de 90 s : la distance / vitesse du tracé donne aussi 90 s, donc médiane = à priori.
  const m = trainModel([
    ...trip("1", T0, 90_000, 90_000),
    ...trip("2", T0, 90_000, 90_000),
    ...trip("3", T0, 90_000, 90_000),
  ], new Map([["L", line]]));
  // À mi-chemin entre a et b : 45 s pour finir a -> b, puis 90 s pour b -> c.
  const r = predict(m, line, 250, T0, 2)!;
  assertAlmostEquals(r.eta, T0 + 135_000, 1);
  assertEquals(r.learned, 1);
  assertEquals(predict(m, line, 600, T0, 1), null); // b déjà dépassé
  // Sans historique : distance / 18 km/h (500 m -> 100 s).
  assertEquals(predict(emptyModel(), line, 0, T0, 1)?.eta, T0 + 100_000);
});

Deno.test("predict ramène une médiane peu fiable vers distance / vitesse", () => {
  // Une seule observation a->b de 300 s, vitesse apprise du tracé 500 m / 300 s.
  const m = trainModel(
    trip("1", T0 + 3 * 3600_000, 300_000, 0).slice(0, 2),
    new Map([["L", line]]),
  );
  // Créneau différent (pas de médiane de créneau), n=1 : (1*300 s + 2*300 s) / 3 = 300 s.
  assertEquals(predict(m, line, 0, T0, 1)?.eta, T0 + 300_000);
});

Deno.test("predict suit l'horaire : départ du terminus à l'heure, pas de retenue aux autres arrêts", () => {
  const m = trainModel([
    ...trip("1", T0, 90_000, 90_000),
    ...trip("2", T0, 90_000, 90_000),
    ...trip("3", T0, 90_000, 90_000),
  ], new Map([["L", line]]));
  const at = (min: number, first = false) => ({
    arr: T0 + min * 60_000,
    dep: T0 + min * 60_000,
    first,
  });
  // Bus au terminus a, départ prévu dans 4 min : il l'attend, puis 90 s + 90 s.
  assertAlmostEquals(
    predict(m, line, 0, T0, 2, { times: new Map([["a", at(4, true)]]) })!.eta,
    T0 + 4 * 60_000 + 180_000,
    1,
  );
  // Départ du terminus à 4 min, c prévu à 12 min : on garde nos temps de parcours (arrivée à 7 min).
  const trip2 = { times: new Map([["a", at(4, true)], ["c", at(12)]]) };
  assertAlmostEquals(
    predict(m, line, 0, T0, 2, trip2)!.eta,
    T0 + 7 * 60_000,
    1,
  );
});

Deno.test("timeline : arrêts suivants, attente au terminus, fin du tracé, coupée à 2 min", () => {
  // Tracé nord-sud d'environ 2 km, à 18 km/h sans historique : 500 m en 100 s.
  const shape = {
    ...line,
    path: [{ lat: 47.6, lng: 6.85 }, { lat: 47.618, lng: 6.85 }],
  };
  const run = (along: number, dep?: number) =>
    timeline(
      emptyModel(),
      shape,
      along,
      T0,
      dep === undefined ? null : {
        times: new Map([["a", {
          arr: T0 + dep * 1000,
          dep: T0 + dep * 1000,
          first: true,
        }]]),
      },
    ).map((s) => [Math.round(s.along), Math.round((s.at - T0) / 1000)]);
  assertEquals(run(0), [[0, 0], [500, 100], [600, 120]]);
  assertEquals(run(0, 30), [[0, 0], [0, 30], [450, 120]]);
  assertEquals(run(0, 600), [[0, 0], [0, 120]]); // départ dans 10 min
  assertEquals(run(1200), [[1200, 0], [1800, 120]]); // dernier arrêt passé
  assertEquals(run(2100), [[2100, 0]]); // au bout du tracé
});

// Réponse réelle de siv.optymo.fr/getinfo.php?id=st_d18jdcmrumbh8rh03r6g
const BIKE_HTML =
  `<div style='font-family: Verdana, Arial, Helvetica, sans-serif; font-size: 12px;'><img src='css/vls.png' style='vertical-align: middle; display: inline-block;'/> <h3 style='vertical-align: middle; display: inline-block;'>ATRIA</h3><br />Vélos disponibles : <b>12/20</b><br /><p>Mise à jour : 11:46:41</p></div>`;

Deno.test("parseBikeStation lit vélos disponibles, capacité et heure de mise à jour", () => {
  const now = Temporal.Instant.from("2026-12-21T10:47:00Z"); // 11:47 à Paris
  assertEquals(parseBikeStation(BIKE_HTML, now), {
    available: 12,
    capacity: 20,
    updated_at: "2026-12-21T10:46:41.000Z",
  });
  // Relevé de 23:59 lu juste après minuit : la veille.
  const html = BIKE_HTML.replace("11:46:41", "23:59:50");
  assertEquals(
    parseBikeStation(html, Temporal.Instant.from("2026-12-21T23:00:10Z"))
      ?.updated_at,
    "2026-12-21T22:59:50.000Z",
  );
  assertEquals(parseBikeStation("<p>Erreur</p>", now), null);
});

Deno.test("trainBikeModel : médiane par créneau, repli sur l'heure puis sur la station", () => {
  const at = (s: string, available: number, station_code = "A") => ({
    station_code,
    t: Date.parse(s),
    available,
  });
  const m = trainBikeModel([
    ...["14", "15", "16"].flatMap((
      d,
    ) => [at(`2026-12-${d}T07:00:00Z`, 2), at(`2026-12-${d}T08:00:00Z`, 10)]), // lun-mer 8 h et 9 h
    at("2026-12-19T07:00:00Z", 20), // un seul samedi 8 h : trop peu pour le créneau
    at("2026-12-14T12:00:00Z", 5, "B"),
  ]);
  assertEquals(profileAt(m, "A", Date.parse("2026-12-21T07:30:00Z")), 2); // lundi 8 h
  assertEquals(profileAt(m, "A", Date.parse("2026-12-26T07:10:00Z")), 2); // samedi 8 h -> médiane de 8 h tous jours
  assertEquals(profileAt(m, "A", Date.parse("2026-12-21T03:00:00Z")), 10); // 4 h jamais vue -> médiane de la station
  assertEquals(profileAt(m, "B", Date.parse("2026-12-21T03:00:00Z")), 5);
  assertEquals(profileAt(m, "C", Date.parse("2026-12-21T03:00:00Z")), null);

  const now = Date.parse("2026-12-21T07:00:00Z");
  assertEquals(forecastBikes(m, "A", 6, 20, now, 0), 6); // maintenant = état actuel
  assertEquals(forecastBikes(m, "A", 6, 20, now, 60), 14); // + variation habituelle de 8 h à 9 h (2 -> 10), vue 3 jours
  assertEquals(forecastBikes(m, "A", 12, 12, now, 60), 12); // jamais au-delà de la capacité
  assertEquals(forecastBikes(m, "C", 3, 10, now, 30), 3); // sans historique : état actuel
  // Un seul jour connu : pas de variation fiable, état actuel.
  const one = trainBikeModel(
    [0, 1, 2].flatMap((
      k,
    ) => [at(`2026-12-14T07:0${k}:00Z`, 2), at(`2026-12-14T08:0${k}:00Z`, 10)]),
  );
  assertEquals(
    forecastBikes(one, "A", 6, 20, Date.parse("2026-12-21T07:00:00Z"), 60),
    6,
  );
});

Deno.test("défauts vélo : vote majoritaire et re-signalement", () => {
  const db = openDb(":memory:");
  const id = reportDefect(db, "123", "Frein avant HS");
  assertEquals(reportDefect(db, "123", "Frein avant HS"), id); // même défaut ouvert ⇒ simple vote
  assertEquals(listDefects(db, "123")[0].present, 2);
  voteDefect(db, id, false);
  voteDefect(db, id, false);
  assertEquals(listDefects(db, "123")[0].isFixed, false); // 2 contre 2
  voteDefect(db, id, false);
  assertEquals(listDefects(db, "123")[0].isFixed, true);
  const again = reportDefect(db, "123", "Frein avant HS"); // revenu après correction
  assertEquals(again !== id, true);
  assertEquals(listDefects(db, "123").map((d) => [d.id, d.isFixed]), [[
    again,
    false,
  ], [id, true]]);
  assertEquals(listDefects(db, "456"), []);
});

Deno.test("alignInOrder associe dans l'ordre, sans croisement, chaque élément au plus une fois", () => {
  assertEquals(alignInOrder([1, 5, 9], [2, 8], () => 3), [0, 2]); // 5 reste seul : 8 est plus près de 9
  assertEquals(alignInOrder([1, 5], [6, 2], () => 3), [-1, 0]); // pas de croisement : listes supposées triées
  assertEquals(alignInOrder([10], [1], () => 3), [-1]); // au-delà de la tolérance
});

Deno.test("announcementsOf : un bus qu'Optymo a retiré de sa liste ne prend pas l'annonce du suivant", () => {
  const m = (min: number) => min * 60_000;
  // Cas réel (Rubans, 21/12 16h07) : le véhicule 3 arrive (nous : 1 min) ; Optymo ne liste plus que le suivant, à 9 min.
  assertEquals(announcementsOf([m(9)], [m(1)], 0), [null]);
  // Le suivant, s'il est vu, prend bien son annonce ; l'ordre de `ours` est libre.
  assertEquals(announcementsOf([m(9)], [m(10), m(1)], 0), [m(9), null]);
  assertEquals(announcementsOf([m(1.5), m(9)], [m(1), m(10)], 0), [
    m(1.5),
    m(9),
  ]);
  assertEquals(announcementsOf([m(9)], [null, m(8)], 0), [null, m(9)]);
});

Deno.test("announcementForStill saute les annonces des bus qui précèdent un bus à l'arrêt", () => {
  const m = (min: number) => min * 60_000;
  // Notre modèle dit 5 min (bus supposé repartir aussitôt) ; Optymo annonce 1 min (bus devant) puis 9 min.
  assertEquals(announcementForStill([m(1), m(9)], [], m(5), 0), m(9));
  // Annonce un peu plus tôt que notre estimation (moins de 3 min) : c'est bien ce bus...
  assertEquals(announcementForStill([m(1), m(4)], [], m(5), 0), m(4));
  // ... sauf si elle revient à un autre bus vu sur la ligne.
  assertEquals(
    announcementForStill([m(1), m(4), m(12)], [m(3.5)], m(5), 0),
    m(12),
  );
  assertEquals(
    announcementForStill([m(1), m(9), m(20)], [m(8.5)], m(5), 0),
    m(20),
  ); // 9 min : le bus derrière
  assertEquals(announcementForStill([m(1)], [], m(5), 0), null); // 4 min plus tôt : le bus devant
});

Deno.test("stillDelay retarde un bus à l'arrêt jusqu'à son annonce au prochain arrêt, jamais l'avance", () => {
  const m = (min: number) => min * 60_000;
  assertEquals(stillDelay(m(9), m(5)), m(4)); // attend son horaire : 4 min de plus
  assertEquals(stillDelay(m(4), m(5)), 0); // annoncé plus tôt que nous : on garde notre temps
  assertEquals(stillDelay(null, m(5)), 0);
});

Deno.test("blendWithOptymo mêle 30 % de l'annonce de ce bus, seulement au-delà de 5 min", () => {
  const m = (min: number) => min * 60_000;
  assertAlmostEquals(
    blendWithOptymo(m(14), m(10), 0),
    0.7 * m(10) + 0.3 * m(14),
  );
  assertEquals(blendWithOptymo(m(5), m(4), 0), m(4)); // moins de 5 min : notre position prime
  assertEquals(blendWithOptymo(null, m(10), 0), m(10)); // pas d'annonce pour ce bus
});

Deno.test("summarize : part à 2 min près et part de bus en avance", () => {
  const s = summarize([-3, -1, 0, 2, 5])!;
  assertAlmostEquals(s.within2, 60); // -1, 0, 2 : bornes incluses
  assertAlmostEquals(s.early, 20); // -3 seulement : 1 min d'avance ne compte pas
});

Deno.test("trainModel mutualise un segment commun à plusieurs tracés", () => {
  const m = trainModel(trip("1", T0, 60_000, 120_000), new Map([["L", line]]));
  const M: Shape = {
    ...line,
    shape_id: "M",
    ligne: "8",
    ends: ["A", "B"],
    stops: [{ code: "a", along: 0 }, { code: "b", along: 500 }],
  };
  const r = predict(m, M, 0, T0, 1)!;
  assertEquals(r.learned, 1); // le segment a -> b, appris sur L, est connu de M
  // M n'a pas de vitesse apprise : à priori 500 m / 18 km/h = 100 s. Médiane tous créneaux (60 s, n = 1) : (60 + 2 × 100) / 3
  // = 86,7 s ; médiane du créneau (60 s, n = 1) : (60 + 2 × 86,7) / 3 = 77,8 s.
  assertAlmostEquals(r.eta, T0 + 700_000 / 9, 1);
});

Deno.test("trainModel ramène la médiane d'un créneau peu observé vers la médiane tous créneaux", () => {
  // Un passage a -> b à 9 h (120 s), trois à 10 h (60 s) : médiane tous créneaux 60 s, n = 4.
  const m = trainModel([
    ...trip("1", T0, 120_000, 120_000),
    ...trip("2", T0 + 3600_000, 60_000, 120_000),
    ...trip("3", T0 + 3600_000, 60_000, 120_000),
    ...trip("4", T0 + 3600_000, 60_000, 120_000),
  ], new Map([["L", line]]));
  // Vitesse du tracé : 4 000 m en 780 s, donc a -> b à priori 500 / (4000 / 780) = 97,5 s.
  const prior = 500 / (4000 / 780) * 1000;
  const all = (4 * 60_000 + 2 * prior) / 6; // ramenée vers l'à priori : (4 × 60 + 2 × 97,5) / 6 = 72,5 s
  const expected = (120_000 + 2 * all) / 3; // créneau de 9 h, n = 1 : (120 + 2 × 72,5) / 3 = 88,3 s
  assertAlmostEquals(segmentTime(m, line, 0, slotOf(T0)).ms, expected, 1);
});

Deno.test("predict prend le créneau de l'heure où chaque segment est parcouru, pas celui du départ", () => {
  // b -> c : 60 s à 9 h, 120 s à 10 h (20 passages chacun). a -> b : 60 s partout.
  const at9 = Array.from(
    { length: 20 },
    (_, k) => trip(`p${k}`, T0 + k * 1000, 60_000, 60_000),
  ).flat();
  const at10 = Array.from(
    { length: 20 },
    (_, k) => trip(`q${k}`, T0 + 3600_000 + k * 1000, 60_000, 120_000),
  ).flat();
  const m = trainModel([...at9, ...at10], new Map([["L", line]]));
  const start = T0 + 59.5 * 60_000; // 9 h 59 min 30 s à Paris (a -> b ≈ 59 s avec l'effet réseau de 9 h)
  const arrivalB = start + segmentTime(m, line, 0, slotOf(start)).ms; // 10 h 00 : le segment suivant est parcouru à 10 h
  assertEquals(slotOf(arrivalB), "sem|10");
  const bc = segmentTime(m, line, 1, "sem|10").ms;
  assert(Math.abs(bc - segmentTime(m, line, 1, "sem|09").ms) > 30_000); // les deux créneaux se distinguent
  assertAlmostEquals(predict(m, line, 0, start, 2)!.eta, arrivalB + bc, 1);
});

Deno.test("trainModel : effet réseau du créneau, appliqué au repli tous créneaux", () => {
  // 20 passages à 9 h (60 s par segment), 20 à 21 h (48 s) : médiane tous créneaux 54 s.
  const at9 = Array.from(
    { length: 20 },
    (_, k) => trip(`p${k}`, T0 + k * 1000, 60_000, 60_000),
  ).flat();
  const at21 = Array.from(
    { length: 20 },
    (_, k) => trip(`q${k}`, T0 + 12 * 3600_000 + k * 1000, 48_000, 48_000),
  )
    .flat();
  const m = trainModel([...at9, ...at21], new Map([["L", line]]));
  assertAlmostEquals(m.slotFactor.get("sem|21")!, 48 / 54, 1e-9);
  assertAlmostEquals(m.slotFactor.get("sem|09")!, 60 / 54, 1e-9);
  assertEquals(m.slotFactor.get("sem|15"), undefined); // créneau sans observation : ×1
  const noFactor = { ...m, slotFactor: new Map<string, number>() };
  assertEquals(
    segmentTime(m, line, 0, "sem|15").ms,
    segmentTime(noFactor, line, 0, "sem|15").ms,
  );
  // Créneau vide mais avec effet réseau : le repli tous créneaux est multiplié par l'effet.
  const evening = {
    ...m,
    segSlot: new Map(),
    slotFactor: new Map([["sem|21", 0.8]]),
  };
  assertAlmostEquals(
    segmentTime(evening, line, 0, "sem|21").ms,
    0.8 * segmentTime(noFactor, line, 0, "sem|15").ms,
    1e-6,
  );
});

Deno.test("slotOf : jours fériés et lundi de Pâques, Ascension, Pentecôte comptés comme dimanche", () => {
  const day = (d: string) => slotOf(Date.parse(`${d}T12:00:00Z`)).split("|")[0];
  assertEquals(
    ["2026-12-25", "2027-03-29", "2027-05-06", "2027-05-17"].map(day),
    ["dim", "dim", "dim", "dim"],
  );
  assertEquals(day("2026-12-24"), "sem");
});

Deno.test("blendWithOptymo : poids 0 à 5 min, 15 % à 7,5 min, 30 % dès 10 min", () => {
  const m = (min: number) => min * 60_000;
  assertEquals(blendWithOptymo(m(20), m(5), 0), m(5));
  assertAlmostEquals(
    blendWithOptymo(m(20), m(7.5), 0),
    m(7.5) + 0.15 * m(12.5),
    1,
  );
  assertAlmostEquals(blendWithOptymo(m(20), m(10), 0), m(10) + 0.3 * m(10), 1);
  assertAlmostEquals(blendWithOptymo(m(20), m(12), 0), m(12) + 0.3 * m(8), 1);
});

Deno.test("movingOn : le tracé qui mène à la destination l'emporte, jamais un tracé qui en part", () => {
  const trunk: Shape = { ...shape, shape_id: "C", ends: ["Sud", "Centre"] };
  const toNord: Shape = { ...shape, shape_id: "N", ends: ["Sud", "Nord"] };
  const fromNord: Shape = { ...shape, shape_id: "R", ends: ["Nord", "Sud"] };
  const prev = at(47.632, 0), cur = at(47.636, 60);
  assertEquals(
    movingOn([trunk, toNord], prev, cur, "Nord")?.shape.shape_id,
    "N",
  ); // listé en second, mais mène à Nord
  assertEquals(movingOn([fromNord], prev, cur, "Nord"), null); // part de Nord : rejeté
  assert(movingOn([fromNord], prev, cur, "Aéroparc/République") !== null); // suburbain : rien n'est écarté
});

Deno.test("waitingAt : un bus au premier arrêt du tracé vers sa destination, ni au milieu ni sur un autre tracé", () => {
  const toNord: Shape = { ...shape, shape_id: "N", ends: ["Sud", "Nord"] };
  const au = (lat: number) => ({ lat, lng: 6.85 });
  assertEquals(waitingAt([toNord], au(47.633), "Nord")?.shape.shape_id, "N"); // à 334 m, premier arrêt
  assertEquals(waitingAt([toNord], au(47.636), "Nord"), null); // à 667 m : déjà en route
  assertEquals(waitingAt([toNord], au(47.633), "Ouest"), null); // aucun tracé ne mène à Ouest
});

// Aller-retour le long d'un méridien : ~1112 m dans chaque sens, 2224 m au total.
const ALLER_RETOUR = [47.630, 47.640, 47.630].map((lat) => ({
  lat,
  lng: 6.85,
}));
const BOUCLE: Shape = {
  shape_id: "UN1",
  ligne: "1",
  path: ALLER_RETOUR,
  stops: [],
  ends: ["", ""],
};
const ici = (lat: number, lng = 6.85) => ({ lat, lng });

Deno.test("passesOnPath : un tracé en aller-retour passe deux fois au droit d'un point", () => {
  const passes = passesOnPath(ALLER_RETOUR, ici(47.634));
  assertEquals(passes.length, 2);
  assertAlmostEquals(passes[0].along, 445, 2);
  assertAlmostEquals(passes[1].along, 1779, 2);
  assertEquals(passesOnPath([ici(47.630)], ici(47.634)), [
    { along: 0, offset: Infinity },
  ]);
});

Deno.test("movingOn : retient le passage où le bus avance de la distance parcourue", () => {
  for (
    const [de, vers, a0, a1] of [
      [47.633, 47.635, 334, 556],
      [47.635, 47.633, 1668, 1890],
    ]
  ) {
    const r = movingOn([BOUCLE], ici(de), ici(vers), "");
    assert(r);
    assertAlmostEquals(r.a0, a0, 2);
    assertAlmostEquals(r.a1, a1, 2);
  }
  assertEquals(movingOn([BOUCLE], ici(47.633), ici(47.633), ""), null);
});

Deno.test("alongAfter : premier passage après le dernier arrêt desservi", () => {
  assertAlmostEquals(alongAfter(BOUCLE, ici(47.634))!, 445, 2);
  assertAlmostEquals(alongAfter(BOUCLE, ici(47.634), 1500)!, 1779, 2);
  assertEquals(alongAfter(BOUCLE, ici(47.634, 6.853)), null); // ~225 m à côté
});

const heure = (min: number) =>
  new Date(Date.parse("2026-12-21T10:00:00.000Z") + min * 60_000)
    .toISOString();

Deno.test("base : une position pas plus récente que la dernière du bus est ignorée", () => {
  const db = openDb(":memory:");
  const q = db.prepare(
    "INSERT INTO positions VALUES (?, '1', 'A', ?, 47.63, 6.85, '', ?)",
  );
  const add = (bus: string, min: number) =>
    Number(q.run(bus, heure(min), heure(min)).changes);
  assertEquals(add("1", 5), 1);
  assertEquals(add("1", 5), 0);
  assertEquals(add("1", 4), 0);
  assertEquals(add("1", 6), 1);
  assertEquals(add("2", 4), 1);
});

Deno.test("prunePassages efface les annonces de plus de 90 jours, de cet arrêt seulement", () => {
  const db = openDb(":memory:");
  const now = Date.parse(heure(0)), jour = 24 * 60;
  const q = db.prepare(
    "INSERT INTO passages VALUES (?, ?, 0, '1', 'A', '7 min', NULL)",
  );
  for (
    const [j, stop] of [[91, "a"], [89, "a"], [0, "a"], [91, "b"]] as const
  ) {
    q.run(heure(-j * jour), stop);
  }
  prunePassages(db, "a", now);
  assertEquals(
    db.prepare("SELECT stop_code, fetched_at FROM passages ORDER BY rowid")
      .all().map((r) => [r.stop_code, r.fetched_at]),
    [["a", heure(-89 * jour)], ["a", heure(0)], ["b", heure(-91 * jour)]],
  );
});

Deno.test("base : le même passage à moins de 10 min est ignoré", () => {
  const db = openDb(":memory:");
  const q = db.prepare(
    "INSERT INTO arrivals VALUES (?, '1', ?, 'UN1', 'S', ?)",
  );
  const add = (min: number, bus = "1", course = "A") =>
    Number(q.run(bus, course, heure(min)).changes);
  assertEquals(add(20), 1);
  assertEquals(add(29), 0);
  assertEquals(add(11), 0);
  assertEquals(add(21, "1", "B"), 1);
  assertEquals(add(20, "2"), 1);
  assertEquals(add(31), 1);
  assertEquals(add(9), 1);
});

// Ligne 1 vue il y a 2 jours puis plus rien, alors que 2 courses théoriques sont en cours à 9 h 10 (Paris). Flux des bus lu
// sans trou depuis `depuis` min, la dernière fois il y a `derniere` min.
function sansBus(depuis: number, derniere = 0) {
  const now = Date.parse("2026-12-21T09:10:00+01:00");
  const iso = (ms: number) => new Date(ms).toISOString();
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO positions VALUES ('1', '1', 'A', ?, 47.63, 6.85, '', ?)",
  ).run(iso(now - 2 * 86_400_000), iso(now - 2 * 86_400_000));
  const read = {
    since: now - depuis * 60_000,
    last: now - derniere * 60_000,
  };
  const shape: Shape = {
    shape_id: "S",
    ligne: "1",
    path: [],
    stops: [],
    ends: ["A", "B"],
  };
  // Deux courses de 9 h à 9 h 30 (secondes depuis minuit).
  const course = {
    service: "S1",
    times: new Map([["a", { arr: 32400, dep: 32400, first: true }], ["b", {
      arr: 34200,
      dep: 34200,
      first: false,
    }]]),
  };
  const tt: Timetable = {
    trips: new Map([["S", [course, course]]]),
    calendar: [],
    dates: [{ service_id: "S1", date: "20261221", exception_type: "1" }],
    active: new Map(),
  };
  detectDisruptions(db, new Map([["1", [shape]]]), tt, {
    urb: read,
    sub: read,
  }, now);
  return db.prepare("SELECT lignes FROM disruptions WHERE kind = 'sans_bus'")
    .all().map((r) => r.lignes);
}

Deno.test("detectDisruptions : ligne sans bus quand le flux a été lu pendant les 20 dernières minutes", () => {
  assertEquals(sansBus(20), ["1"]);
});

Deno.test("detectDisruptions : pas de ligne sans bus après un redémarrage ou une panne du flux", () => {
  assertEquals(sansBus(2), []);
  assertEquals(sansBus(60, 5), []);
});

Deno.test("findTrip : course après minuit du service de la veille, horaires en ms epoch", () => {
  const shape: Shape = {
    shape_id: "S",
    ligne: "1",
    path: [],
    stops: [{ code: "a", along: 0 }, { code: "b", along: 1000 }],
    ends: ["A", "B"],
  };
  const course = (debut: number) => ({
    service: "S1",
    times: new Map([["a", { arr: debut, dep: debut, first: true }], ["b", {
      arr: debut + 1200,
      dep: debut + 1200,
      first: false,
    }]]),
  });
  const tt: Timetable = {
    // 23 h et 25 h (1 h du matin) du service du 21.
    trips: new Map([["S", [course(23 * 3600), course(25 * 3600)]]]),
    calendar: [],
    dates: [{ service_id: "S1", date: "20261221", exception_type: "1" }],
    active: new Map(),
  };
  const at = (hm: string) => Date.parse(`2026-12-22T${hm}:00+01:00`);
  const trip = findTrip(tt, shape, 500, at("01:10"))!;
  assertEquals(trip.times.get("a"), {
    arr: at("01:00"),
    dep: at("01:00"),
    first: true,
  });
  assertEquals(trip.times.get("b"), {
    arr: at("01:20"),
    dep: at("01:20"),
    first: false,
  });
  assertEquals(findTrip(tt, shape, 500, at("12:00")), null);
});

Deno.test("stillStopIndex : un bus immobile à son arrêt, au GPS près, est annoncé au suivant", () => {
  const shape = {
    stops: [{ code: "a", along: 0 }, { code: "b", along: 1000 }, {
      code: "c",
      along: 2000,
    }],
  } as Shape;
  assertEquals(stillStopIndex(shape, 990, 2), 2); // 10 m avant b : il y est
  assertEquals(stillStopIndex(shape, 900, 2), 1); // 100 m avant b : il y va
  assertEquals(stillStopIndex(shape, 990, 1), -1); // b visé : pas d'annonce à lire
});

Deno.test("withOptymo : sans annonce ni arrêt, notre estimation telle quelle", () => {
  const m = (min: number) => min * 60_000;
  assertEquals(withOptymo(m(12), 0, { etas: [], others: [] }, null), {
    eta: m(12),
    own: null,
    delay: 0,
  });
});

Deno.test("withOptymo : un bus à l'arrêt retardé par son annonce au prochain arrêt", () => {
  const m = (min: number) => min * 60_000;
  // Prévu à 3 min au prochain arrêt, annoncé à 7 : 4 min de retard reportées sur l'arrêt visé, sans annonce là-bas.
  const still = { ours: m(3), etas: [m(7)], others: [] };
  assertEquals(withOptymo(m(12), 0, { etas: [], others: [] }, still), {
    eta: m(16),
    own: null,
    delay: m(4),
  });
});

Deno.test("stopPosition : sur un arrêt, entre deux, et hors des extrémités", () => {
  const shape: Shape = {
    shape_id: "T",
    ligne: "1",
    path: [],
    ends: ["", ""],
    stops: [100, 500, 900].map((along) => ({ code: String(along), along })),
  };
  assertEquals(
    [0, 90, 300, 480, 525, 600, 2000].map((a) => stopPosition(shape, a)),
    [0, 0, 0.5, 1, 1, 1.5, 2],
  );
});
