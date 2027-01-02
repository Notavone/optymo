import { zipOf } from "./zip_test_util.ts";
import {
  assert,
  assertAlmostEquals,
  assertEquals,
  assertThrows,
} from "@std/assert";
import {
  alignInOrder,
  announcementForStill,
  announcementsOf,
  blendWithOptymo,
  matchSnapshot,
  stillDelay,
  withOptymo,
} from "../shared/accuracy.ts";
import { confidenceAt, summarize } from "./backtest.ts";
import { listDefects, reportDefect, voteDefect } from "./bikeDefects.ts";
import { openDb } from "./db.ts";
import {
  alongAfter,
  detectArrivals,
  isRepeat,
  movingOn,
  noteRead,
  onePerKey,
  positionTime,
  prunePassages,
  recordBikes,
  type Shape,
  untilNight,
  waitingAt,
} from "./collector.ts";
import {
  horodateToIso,
  parseBikeStation,
  parseBikeStations,
  parseGbfs,
  parsePassages,
  PRIVATE_STATION,
} from "./optymo.ts";
import { stopPosition } from "../shared/busTrack.ts";
import { serviceDate, upcoming } from "../shared/departures.ts";
import { cutPath, measure, passesOnPath } from "../shared/geoUtils.ts";
import {
  forecastBikes,
  profileAt,
  trainBikeModel,
  usualAt,
} from "./bikePredictor.ts";
import {
  emptyModel,
  onOwnShape,
  predict,
  returnTrip,
  segmentTime,
  servedTimes,
  slotOf,
  stillStopIndex,
  timeline,
  trainModel,
} from "./predictor.ts";
import { detectDisruptions, serviceState } from "./external.ts";
import {
  blockTrip,
  courseName,
  departures,
  findTrip,
  nextTrip,
  parseGtfs,
  stopAccess,
  type Timetable,
  tripOn,
} from "./timetable.ts";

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

Deno.test("parseBikeStations laisse de côté la station interdite au public", () => {
  const places = ["st_a", PRIVATE_STATION].map((id) => ({
    nom: id,
    lat: "47.6",
    lng: "6.8",
    src: `https://siv.optymo.fr/getinfo.php?id=${id}`,
  }));
  const html = `var placesVLS = ${JSON.stringify(JSON.stringify(places))};`;
  assertEquals(parseBikeStations(html), [
    { code: "st_a", nom: "st_a", lat: 47.6, lng: 6.8 },
  ]);
});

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

Deno.test("flux des vélos : relevés, capacité, station interdite, flux figé et fermetures", () => {
  const now = Date.parse("2026-12-31T11:31:00Z");
  const status = (over: Record<string, unknown> = {}) => ({
    data: {
      stations: ["st_a", "st_b", PRIVATE_STATION].map((station_id) => ({
        station_id,
        num_bikes_available: 7,
        num_docks_available: 2,
        last_reported: now / 1000 - 60,
        is_installed: true,
        is_renting: true,
        is_returning: true,
        ...over,
      })),
    },
  });
  const info = { data: { stations: [{ station_id: "st_a", capacity: 10 }] } };
  const read = parseGbfs(status(), info);
  assertEquals(read.map((r) => [r.code, r.available, r.capacity]), [
    ["st_a", 7, 10],
    ["st_b", 7, null], // jamais vélos + places
  ]);
  assertThrows(() => parseGbfs({ data: {} }, info)); // vide

  const db = openDb(":memory:");
  db.exec(
    "INSERT INTO bike_stations (code, nom, lat, lng, capacity) VALUES ('st_a', 'A', 0, 0, NULL), ('st_b', 'B', 0, 0, 20)",
  );
  const at = (min: number) => new Date(now + min * 60_000).toISOString();
  assertEquals(recordBikes(db, read, at(10)).missing, ["st_a", "st_b"]); // figées : rien n'est enregistré
  assertEquals(recordBikes(db, read.slice(1), at(0)), { // ouvertes : rien à noter
    changes: [],
    missing: ["st_a"],
  });
  recordBikes(db, read, at(0));
  const rows = () =>
    db.prepare(
      "SELECT station_code, available, capacity FROM bike_status ORDER BY 1",
    ).all().map((r) => Object.values(r));
  assertEquals(rows(), [["st_a", 7, 10], ["st_b", 7, 20]]);
  const closed = parseGbfs(status({ is_renting: false }), info);
  assertEquals(recordBikes(db, closed, at(2)).changes.length, 2);
  assertEquals(recordBikes(db, closed, at(3)).changes, []); // une ligne par changement
  assertEquals(recordBikes(db, read, at(4)).changes.length, 2); // réouverture
  assertEquals(rows().length, 2); // même heure de relevé : pas de doublon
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
  assertEquals(forecastBikes(m, "A", 16, 10, now, 60), 16); // sauf si la station la dépasse déjà : rien n'est retiré
  assertEquals(forecastBikes(m, "C", 3, 10, now, 30), 3); // sans historique : état actuel
  assertEquals(usualAt(m, "A", now + 3600_000), 10);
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

Deno.test("défauts vélo : un appareil change d'avis, sa précision reste", () => {
  const db = openDb(":memory:");
  const id = reportDefect(db, "123", "Pneu crevé", {
    voter: "a",
    note: "À l'avant",
  });
  reportDefect(db, "123", "Pneu crevé", { voter: "a" }); // même appareil : une seule voix
  voteDefect(db, id, true, { voter: "b" });
  const read = () => {
    const [{ present, fixed, notes }] = listDefects(db, "123");
    return { present, fixed, notes };
  };
  assertEquals(read(), { present: 2, fixed: 0, notes: ["À l'avant"] });
  voteDefect(db, id, false, { voter: "a" });
  assertEquals(read(), { present: 1, fixed: 1, notes: ["À l'avant"] });
  voteDefect(db, id, true); // ancien site, sans identifiant : chaque vote compte
  voteDefect(db, id, true);
  assertEquals(read().present, 3);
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

Deno.test("confidenceAt : part mesurée pour la même attente, null sinon", () => {
  const s = (within2: number, n = 100) => ({ n, within2 });
  const rows = [
    { key: "0-2", model: s(97.6), ml: s(98.2) },
    { key: "3-5", model: s(90, 29), ml: null },
    { key: "11-30", model: s(70.4), ml: null },
  ];
  const at = (name: "model" | "ml", min: number) =>
    confidenceAt(rows, name, min * 60_000);
  assertEquals(at("model", 1), 98);
  assertEquals(at("ml", 1), 98);
  assertEquals(at("model", 30), 70);
  assertEquals(at("model", 30.1), null); // au-delà du backtest
  assertEquals(at("model", 4), null); // 29 cas
  assertEquals(at("model", 8), null); // tranche absente
  assertEquals(at("ml", 20), null); // modèle sans mesure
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
    id: "",
    ligne: "1",
    trace: "S",
    seq: new Int32Array(),
    service: "S1",
    shape_id: "S",
    course: "B",
    dep: 32400,
    end: 34200,
    times: new Map([["a", { arr: 32400, dep: 32400, first: true }], ["b", {
      arr: 34200,
      dep: 34200,
      first: false,
    }]]),
  };
  const tt: Timetable = {
    stops: [],
    trips: new Map([["S", [course, course]]]),
    blocks: [],
    calendar: [],
    dates: [{ service_id: "S1", date: "20261221", exception_type: "1" }],
    active: new Map(),
  };
  const lines = new Map([["1", [shape]]]), reads = { urb: read, sub: read };
  detectDisruptions(db, lines, tt, reads, now);
  const lignes = (kind: string) =>
    db.prepare("SELECT lignes FROM disruptions WHERE kind = ?").all(kind)
      .map((r) => r.lignes);
  return {
    sansBus: lignes("sans_bus"),
    panne: lignes("panne"),
    etat: serviceState(lines, tt, reads, now),
    // 3 h 10 (rien de prévu) et 9 h 10 le lendemain (pas de service).
    nuit: serviceState(lines, tt, reads, now - 6 * 3600_000),
    lendemain: serviceState(lines, tt, reads, now + 86_400_000),
  };
}

Deno.test("detectDisruptions : ligne sans bus quand le flux a été lu pendant les 20 dernières minutes", () => {
  assertEquals(sansBus(20).sansBus, ["1"]);
});

Deno.test("detectDisruptions : pas de ligne sans bus après un redémarrage ou une panne du flux", () => {
  assertEquals(sansBus(2).sansBus, []);
  assertEquals(sansBus(60, 5).sansBus, []);
});

Deno.test("detectDisruptions : un bus hors tracé est une déviation, sauf garé au dépôt ou à peine sorti", () => {
  const now = Date.parse("2026-12-22T10:00:00.000Z");
  const lines = new Map([["1", [{
    shape_id: "UN1",
    ligne: "1",
    path: [{ lat: 47.64, lng: 6.8 }, { lat: 47.64, lng: 6.9 }],
    stops: [],
    ends: ["A", "B"] as [string, string],
  }]]]);
  /** `lats` : la plus récente d'abord, une position toutes les 30 s. */
  const kinds = (...lats: number[]) => {
    const db = openDb(":memory:");
    for (const [k, lat] of [...lats.entries()].reverse()) {
      const t = new Date(now - k * 30_000).toISOString();
      db.prepare(
        "INSERT INTO positions VALUES ('10', '1', 'B', ?, ?, 6.8566, '', ?)",
      ).run(t, lat, t);
    }
    const read = { since: 0, last: now };
    return detectDisruptions(db, lines, null, { urb: read, sub: read }, now)
      .map((f) => f.kind);
  };
  const detour = [47.634, 47.633, 47.632, 47.631, 47.63];
  assertEquals(kinds(...detour), ["deviation"]);
  assertEquals(kinds(47.6222, 47.6223, 47.6221, 47.6224, 47.622), []);
  assertEquals(kinds(...detour, 47.6222), []);
});

Deno.test("serviceState : sans aucun bus reçu, l'horaire distingue la panne de la fin du service", () => {
  assertEquals(sansBus(60, 5).etat, { urb: "marche", sub: "marche" });
  assertEquals(sansBus(60, 5).panne, []);
  // Dernier bus il y a 10 h, 2 courses urbaines en cours, aucune suburbaine.
  const r = sansBus(660, 600);
  assertEquals(r.etat, { urb: "panne", sub: "arret" });
  assertEquals([r.panne, r.sansBus], [["1"], []]);
  assertEquals(r.nuit, { urb: "arret", sub: "arret" });
  assertEquals(r.lendemain, { urb: "arret", sub: "arret" });
});

Deno.test("onePerKey : les demandes simultanées partagent une exécution, erreur comprise", async () => {
  let runs = 0;
  const job = onePerKey((key: string) => {
    runs++;
    return key === "x" ? Promise.reject(new Error(key)) : Promise.resolve(key);
  });
  assertEquals(await Promise.all([job("a"), job("a"), job("b")]), [
    "a",
    "a",
    "b",
  ]);
  assertEquals(runs, 2);
  const failed = await Promise.allSettled([job("x"), job("x")]);
  assertEquals(failed.map((r) => r.status), ["rejected", "rejected"]);
  await job("a"); // finie : la suivante recommence
  assertEquals(runs, 4);
});

Deno.test("noteRead : un flux vide est une panne, pas une lecture", () => {
  const min = 60_000, r = { since: 0, last: 0 };
  noteRead(r, 0, 10 * min);
  assertEquals(r, { since: 0, last: 0 });
  noteRead(r, 5, 20 * min);
  noteRead(r, 5, 22 * min);
  assertEquals(r, { since: 20 * min, last: 22 * min });
  noteRead(r, 0, 24 * min); // la panne commence
  noteRead(r, 5, 30 * min); // les bus reviennent : tout recommence
  assertEquals(r, { since: 30 * min, last: 30 * min });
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
    id: "",
    ligne: "1",
    trace: "S",
    seq: new Int32Array(),
    service: "S1",
    shape_id: "S",
    course: "B",
    dep: debut,
    end: debut + 1200,
    times: new Map([["a", { arr: debut, dep: debut, first: true }], ["b", {
      arr: debut + 1200,
      dep: debut + 1200,
      first: false,
    }]]),
  });
  const tt: Timetable = {
    stops: [],
    // 23 h et 25 h (1 h du matin) du service du 21.
    trips: new Map([["S", [course(23 * 3600), course(25 * 3600)]]]),
    blocks: [],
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

Deno.test("withOptymo : une attente de plus de 16 min est l'annonce du bus suivant, ignorée", () => {
  const m = (min: number) => min * 60_000;
  const delay = (eta: number) =>
    withOptymo(m(12), 0, { etas: [], others: [] }, {
      ours: m(1),
      etas: [eta],
      others: [],
    }).delay;
  assertEquals([delay(m(17)), delay(m(18))], [m(16), 0]);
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

Deno.test("servedTimes : passages de la course en cours seulement, sans les arrêts devant le bus", () => {
  const shape: Shape = {
    shape_id: "T",
    ligne: "1",
    path: [],
    ends: ["", ""],
    stops: ["a", "b", "c", "d"].map((code, i) => ({ code, along: i * 500 })),
  };
  const pass = (stop_code: string, t: number, course = "D") => ({
    course,
    stop_code,
    t,
  });
  const served = (along: number, ...passes: ReturnType<typeof pass>[]) => [
    ...servedTimes(shape, along, "D", passes),
  ];
  // "x" : arrêt d'une autre variante ; le bus est 20 m avant "c", déjà desservi.
  assertEquals(
    served(980, pass("a", 1), pass("b", 2), pass("x", 3), pass("c", 4)),
    [["c", 4], ["b", 2], ["a", 1]],
  );
  // Même course faite juste avant (boucle), puis trajet retour : rien n'en reste, même si "a" manque.
  assertEquals(served(600, pass("a", 1), pass("d", 2), pass("b", 3)), [[
    "b",
    3,
  ]]);
  assertEquals(served(600, pass("a", 1, "A"), pass("b", 3)), [["b", 3]]);
});

// Ligne de 1,1 km entre A et C, dans les deux sens ; le bus fait A->C à 8 h, C->A à 8 h 15 (10 min de pause), A->C à 8 h 25.
const ALLER: Shape = {
  shape_id: "UN1",
  ligne: "1",
  path: [{ lat: 47.63, lng: 6.85 }, { lat: 47.64, lng: 6.85 }],
  stops: [{ code: "a", along: 0 }, { code: "b", along: 556 }, {
    code: "c",
    along: 1112,
  }],
  ends: ["Alpha", "Cité Mairie"],
};
const RETOUR: Shape = {
  ...ALLER,
  shape_id: "UN2",
  path: ALLER.path.toReversed(),
  stops: [{ code: "c", along: 0 }, { code: "b", along: 556 }, {
    code: "a",
    along: 1112,
  }],
  ends: ["Cité Mairie", "Alpha"],
};
const TRACES = new Map([["UN1", ALLER], ["UN2", RETOUR]]);

const horaires = () =>
  parseGtfs(
    zipOf({
      "stops.txt":
        "stop_id,stop_lat,stop_lon\nA,47.63,6.85\nB,47.635,6.85\nC,47.64,6.85\nD,47.7,6.85",
      // Le service V1 finit par une course sur un tracé inconnu ; V2 fait l'aller 7 min plus tard, puis rentre.
      "trips.txt":
        "service_id,trip_id,trip_headsign,block_id,shape_id\nS,t3,Cité,V1,UN1\nS,t1,Cité,V1,UP1\nS,t2,Alpha,V1,UP2\nS,t4,Ailleurs,V1,UN9\nS,u1,Cité,V2,UN1",
      "stop_times.txt":
        `trip_id,arrival_time,departure_time,stop_id,stop_sequence
t1,08:00:00,08:00:00,A,1
t1,08:02:00,08:02:00,B,2
t1,08:05:00,08:05:00,C,3
t2,08:15:00,08:15:00,C,1
t2,08:20:00,08:20:00,A,3
t3,08:25:00,08:25:00,A,1
t3,08:27:00,08:28:00,D,2
t3,08:30:00,08:30:00,C,3
t4,08:40:00,08:40:00,C,1
u1,08:07:00,08:07:00,A,1
u1,08:09:00,08:09:00,B,2
u1,08:12:00,08:12:00,C,3`,
      "calendar_dates.txt": "service_id,date,exception_type\nS,20261221,1",
    }),
    TRACES,
    [
      { code: "a", lat: 47.63, lng: 6.85 },
      { code: "b", lat: 47.635, lng: 6.85 },
      { code: "c", lat: 47.64, lng: 6.85 },
    ],
    [{ ligne: "1", course: "Cité Mairie", shape_id: "UN1", n: 9 }],
  );
const a8h = (min: number) =>
  Date.parse("2026-12-21T08:00:00+01:00") + min * 60_000;
const passage = (stop_code: string, min: number, course = "Cité Mairie") => ({
  pupitre: "7",
  course,
  shape_id: "UN1",
  stop_code,
  t: a8h(min),
});

Deno.test("courseName : destination d'Optymo, la plus vue sur le tracé quand deux conviennent", () => {
  const n = (course: string, shape_id: string, n: number, ligne = "1") => ({
    ligne,
    course,
    shape_id,
    n,
  });
  const vues = [
    n("Cité Mairie", "UN2", 9),
    n("Justice", "UN1", 5),
    n("Cité Mairie", "UN1", 1),
    n("Justice", "UN1", 99, "2"),
  ];
  assertEquals(courseName(ALLER, "Justice", vues), "Justice");
  assertEquals(courseName(ALLER, "Eloie", vues), "Cité Mairie"); // par le nom du dernier arrêt
  assertEquals(
    courseName(RETOUR, "Evette (La Forêt)", vues),
    "Evette (La Forêt)",
  );
});

Deno.test("parseGtfs enchaîne les courses d'un même service voiture, sans sauter une course au tracé inconnu", async () => {
  const tt = await horaires();
  const t1 = blockTrip(tt, [passage("b", 2)], "Cité Mairie", a8h(2))!;
  const t2 = nextTrip(t1)!, t3 = nextTrip(t2)!;
  assertEquals([t1, t2, t3].map((x) => [x.gtfs.shape_id, x.gtfs.course]), [
    ["UN1", "Cité Mairie"],
    ["UN2", "Alpha"],
    ["UN1", "Cité Mairie"],
  ]);
  assertEquals(t2.times.get("c")!.dep, a8h(15));
  assertEquals(nextTrip(t3), null);
});

Deno.test("parseGtfs garde les arrêts que nous ne connaissons pas, avec arrivée et départ", async () => {
  const tt = await horaires();
  const t3 = tt.blocks.flat().find((t) => t.id === "t3")!;
  const h = (min: number) => 8 * 3600 + min * 60;
  assertEquals(
    [0, 3, 6].map((i) => [
      tt.stops[t3.seq[i]].code,
      t3.seq[i + 1],
      t3.seq[i + 2],
    ]),
    [["a", h(25), h(25)], [null, h(27), h(28)], ["c", h(30), h(30)]],
  );
  assertEquals([...t3.times.keys()], ["a", "c"]);
});

Deno.test("accès en fauteuil : hérité de la station, inconnu si les quais d'un arrêt se contredisent", async () => {
  const quais = [
    // code, station, valeur : A accessible, B non, C contredit, D par sa station, E inconnu.
    "SA,47.60,1,,0",
    "SD,47.63,1,,1",
    "a1,47.60,0,SA,1",
    "a2,47.6001,0,SA,1",
    "b1,47.61,0,,2",
    "c1,47.62,0,,1",
    "c2,47.6201,0,,2",
    "d1,47.63,0,SD,0",
    "e1,47.64,,SA,",
  ];
  const tt = await parseGtfs(
    zipOf({
      "stops.txt":
        "stop_id,stop_lat,location_type,parent_station,wheelchair_boarding,stop_lon\n" +
        quais.map((q) => `${q},6.85`).join("\n"),
      "trips.txt":
        "service_id,trip_id,trip_headsign,block_id,shape_id,wheelchair_accessible\nS,t0,Cité,V,UN1,0\nS,t1,Cité,V,UN1,1\nS,t2,Cité,V,UN1,2",
    }),
    TRACES,
    [..."abcdef"].map((code, i) => ({ code, lat: 47.6 + i / 100, lng: 6.85 })),
  );
  assertEquals([...stopAccess(tt)], [
    ["a", true],
    ["b", false],
    ["c", null],
    ["d", true],
    ["e", null],
  ]);
  assertEquals(tt.blocks.flat().map((x) => x.accessible), [null, true, false]);
});

/** Semaine de Noël : SEM du lundi au vendredi, DIM les dimanches et le 25, SOIR le 24, qui finit plus tôt et change de tracé. */
const noel = () =>
  parseGtfs(
    zipOf({
      // "d" a deux quais ; Z, à plus de 50 m de tout, n'a pas de code et ne se rattache que par son nom.
      "stops.txt":
        "stop_id,stop_lat,stop_lon,stop_name\nA,47.63,6.85,\nB,47.635,6.85,\nC,47.64,6.85,\nD1,47.65,6.85,\nD2,47.6501,6.85,\nZ,47.7,6.85,L'Étang\nZ2,47.72,6.85,L'Étang",
      "trips.txt":
        "route_id,service_id,trip_id,trip_headsign,block_id,shape_id\n1,SEM,s1,Cité,V1,UN1\n1,SEM,s2,Cité,V1,UN1\n1,SEM,nuit,Cité,V1,UN1\n1,DIM,d1,Cité,V2,UN1\n1,SOIR,n1,Cité,V3,UN777\n2,SEM,q1,Quais,V4,UN778",
      "stop_times.txt":
        `trip_id,arrival_time,departure_time,stop_id,stop_sequence
s1,08:00:00,08:00:00,A,1
s1,08:01:50,08:02:50,B,2
s1,08:05:00,08:05:00,C,3
s2,21:00:00,21:00:00,A,1
s2,21:02:00,21:02:00,B,2
s2,21:05:00,21:05:00,C,3
nuit,24:20:00,24:20:00,A,1
nuit,24:25:00,24:25:00,C,2
d1,10:00:00,10:00:00,A,1
d1,10:05:00,10:05:00,C,2
n1,18:00:00,18:00:00,A,1
n1,18:05:00,18:05:00,C,2
q1,12:00:00,12:00:00,D1,1
q1,12:01:00,12:01:00,D2,2
q1,12:05:00,12:05:00,Z,3
q1,12:06:00,12:06:00,Z2,4`,
      "calendar.txt":
        "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nSEM,1,1,1,1,1,0,0,20261001,20270105\nDIM,0,0,0,0,0,0,1,20261001,20270105",
      "calendar_dates.txt":
        "service_id,date,exception_type\nSEM,20261224,2\nSEM,20261225,2\nDIM,20261225,1\nSOIR,20261224,1",
    }),
    TRACES,
    [
      { code: "a", lat: 47.63, lng: 6.85 },
      { code: "b", lat: 47.635, lng: 6.85 },
      { code: "c", lat: 47.64, lng: 6.85 },
      { code: "d", lat: 47.65, lng: 6.85 },
      { code: "etang", nom: "l'etang", lat: 47.701, lng: 6.85 }, // à 111 m du quai Z, à 2 km de Z2
      { code: "sans", nom: "Etang", lat: 47.7, lng: 6.8508 }, // à 60 m de Z, mais un autre nom
    ],
  );
const paris = (ms: number) =>
  new Date(ms).toLocaleString("sv-SE", { timeZone: "Europe/Paris" })
    .slice(5, 16);

Deno.test("departures : semaine, 24 décembre, jour férié, samedi sans bus, dimanche et après minuit", async () => {
  const now = Date.parse("2026-12-23T00:10:00+01:00");
  const { last, stops } = departures(await noel(), ["a"], now);
  assertEquals(last, "2026-12-29");
  const next = upcoming(stops.a!, now);
  assertEquals(next.map((d) => paris(d.at)), [
    "12-23 00:20", // service du mardi
    "12-23 08:00",
    "12-23 21:00",
    "12-24 00:20",
    "12-24 18:00", // tracé inconnu de nous, mais vrai départ
    "12-25 10:00",
    "12-27 10:00",
    "12-28 08:00",
    "12-28 21:00",
    "12-29 00:20",
    "12-29 08:00",
    "12-29 21:00",
    "12-30 00:20", // fin du service du 29
  ]);
  // La nuit se lit avec la veille : le dernier jour gardé est complet.
  assertEquals(serviceDate(next[0].at), "2026-12-22");
  assertEquals(serviceDate(next.at(-1)!.at), last);
});

Deno.test("departures : sans l'arrivée au terminus, un seul départ pour deux quais, quai éloigné de même nom, null sans horaire", async () => {
  const now = Date.parse("2026-12-23T07:00:00+01:00");
  const codes = ["b", "c", "d", "etang", "sans", "inconnu", "__proto__"];
  const { stops } = departures(await noel(), codes, now);
  assertEquals(Object.keys(stops), codes);
  const first = upcoming(stops.b!, now)[0];
  assertEquals([first.ligne, paris(first.at)], ["1", "12-23 08:02"]); // le départ, pas l'arrivée ; minute entamée
  assertEquals(paris(upcoming(stops.d!, now)[0].at), "12-23 12:01");
  assertEquals(paris(upcoming(stops.etang!, now)[0].at), "12-23 12:05");
  assertEquals(
    ["c", "sans", "inconnu", "__proto__"].map((c) =>
      Object.getOwnPropertyDescriptor(stops, c)!.value
    ),
    [null, null, null, null],
  );
});

Deno.test("departures : s'arrête au dernier jour connu de l'horaire", async () => {
  const tt = await noel();
  const last = (day: string) =>
    departures(tt, ["a"], Date.parse(`${day}T12:00:00+01:00`)).last;
  assertEquals(last("2027-01-03"), "2027-01-05");
  assertEquals(last("2027-02-01"), "2027-01-05"); // horaire périmé : le site dit qu'il n'a rien de plus
});

Deno.test("departures : s'arrête avec le premier réseau fini, une date de suppression ne prolonge rien", async () => {
  const tt = await noel();
  const last = () =>
    departures(tt, ["a"], Date.parse("2026-12-28T12:00:00+01:00")).last;
  tt.calendar.push({ service_id: "UN1", end_date: "20261230" });
  assertEquals(last(), "2026-12-30");
  tt.dates.push({
    service_id: "UN1",
    date: "20270110",
    exception_type: "2",
  });
  assertEquals(last(), "2026-12-30");
  tt.dates.push({
    service_id: "UN1",
    date: "20270102",
    exception_type: "1",
  });
  assertEquals(last(), "2027-01-02");
});

Deno.test("departures : le nom du quai l'emporte sur un arrêt plus proche, deux bus à la même minute n'en font qu'un", async () => {
  const tt = await parseGtfs(
    zipOf({
      "stops.txt":
        "stop_id,stop_name,stop_lat,stop_lon,wheelchair_boarding\nF,Liberté Follereau,47.6300,6.85,1\nM,Liberté Madrid,47.6303,6.85,2\nI,I.U.T.,47.6413,6.85,1\nZ,Dépôt,47.7,6.85,1",
      "trips.txt":
        "route_id,service_id,trip_id,trip_headsign,block_id,shape_id\n8,S,t1,Essert,V1,X\n8,S,t2,Essert,V2,X",
      "stop_times.txt":
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence\nt1,08:00:05,08:00:05,F,1\nt1,08:05:00,08:05:00,I,2\nt1,08:09:00,08:09:00,Z,3\nt2,08:00:40,08:00:40,F,1\nt2,08:06:00,08:06:00,Z,2",
      "calendar_dates.txt": "service_id,date,exception_type\nS,20261221,1",
    }),
    TRACES,
    [
      { code: "follereau", nom: "Liberté Follereau", lat: 47.6304, lng: 6.85 },
      { code: "madrid", nom: "Liberté Madrid", lat: 47.6302, lng: 6.85 },
      { code: "iut", nom: "IUT", lat: 47.64, lng: 6.85 },
    ],
  );
  const { stops } = departures(tt, ["follereau", "madrid", "iut"], a8h(-60));
  assertEquals(
    ["follereau", "iut"].map((c) =>
      upcoming(stops[c]!, a8h(-60)).map((d) => d.at)
    ),
    [[a8h(0)], [a8h(5)]],
  );
  assertEquals(stops.madrid, null);
  // Suivi des bus : toujours le plus proche à moins de 50 m.
  assertEquals(tt.stops.map((s) => s.code), ["madrid", "madrid", null, null]);
  // Accès en fauteuil : le nom ne sert qu'aux quais sans arrêt à moins de 50 m.
  assertEquals([...stopAccess(tt)], [["madrid", null], ["iut", true]]);
});

Deno.test("departures : heure de Paris juste après un changement d'heure, 7 jours même la veille", async () => {
  const tt = await noel();
  // Dimanche 25 octobre 2026, 25 heures ; demandé le 24 à 0 h 30, puis le 25 à 0 h 30.
  for (const day of ["2026-10-24", "2026-10-25"]) {
    const now = Date.parse(`${day}T00:30:00+02:00`);
    const { last, stops } = departures(tt, ["a"], now);
    assertEquals(last, day === "2026-10-24" ? "2026-10-30" : "2026-10-31");
    const at = upcoming(stops.a!, now).map((d) => paris(d.at));
    assertEquals(at.slice(0, 2), ["10-25 10:00", "10-26 08:00"]);
  }
});

Deno.test("parseGtfs relie par le dessin un tracé qui change de numéro, au dernier publié", async () => {
  const points = (id: string, ...lats: string[]) =>
    lats.map((lat, i) => `${id},${lat},6.85000049,${i + 1}`).join("\n");
  const nord = (shape_id: string, end: number): Shape => ({
    ...BOUCLE,
    shape_id,
    path: [{ lat: 47.65, lng: 6.85 }, { lat: end, lng: 6.85 }],
  });
  const tt = await parseGtfs(
    zipOf({
      "stops.txt": "stop_id,stop_lat,stop_lon\nA,47.63,6.85\nC,47.64,6.85",
      "trips.txt":
        "route_id,service_id,trip_id,trip_headsign,block_id,shape_id\n1,S,t1,Cité,V1,UN61\n1,S,t2,Alpha,V1,UN62\n2,S,t3,Cité,V2,UN61b\n1,S,t4,Nord,V3,UN8",
      "shapes.txt": [
        "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence",
        points("UN61", "47.63000049", "47.63999951"), // l'aller, sous un numéro que nous n'avons pas
        points("UN62", "47.64000000", "47.63500000"), // demi-tour avant la fin : une autre variante
        points("UN61b", "47.63000000", "47.64000000"), // même dessin, autre ligne
        points("UN8", "47.65000000", "47.66000000"), // le GTFS garde le dessin d'avant les travaux
      ].join("\n"),
      "stop_times.txt":
        `trip_id,arrival_time,departure_time,stop_id,stop_sequence
t1,08:00:00,08:00:00,A,1
t1,08:05:00,08:05:00,C,2
t2,08:15:00,08:15:00,C,1
t3,08:00:00,08:00:00,A,1
t4,08:00:00,08:00:00,A,1`,
      "calendar_dates.txt": "service_id,date,exception_type\nS,20261221,1",
    }),
    // Optymo a publié l'aller sous deux numéros ; les bus en direct suivent le dernier. Et il a modifié UN8, dont UN7 garde
    // l'ancien dessin.
    new Map([
      ...TRACES,
      ["UN9", { ...ALLER, shape_id: "UN9" }],
      ["UN7", nord("UN7", 47.66)],
      ["UN8", nord("UN8", 47.67)],
    ]),
    [{ code: "a", lat: 47.63, lng: 6.85 }, {
      code: "c",
      lat: 47.64,
      lng: 6.85,
    }],
    // La destination affichée ne s'est encore vue que sous l'ancien numéro.
    [
      { ligne: "1", course: "Cité", shape_id: "UN5", n: 5 },
      { ligne: "1", course: "Cité Mairie", shape_id: "UN1", n: 2 },
    ],
  );
  assertEquals(
    tt.blocks.flat().map((x) => [x.id, x.shape_id, x.course]),
    [["t1", "UN9", "Cité Mairie"], ["t2", "", "Alpha"], ["t3", "", "Cité"], [
      "t4",
      "UN8",
      "Nord",
    ]],
  );
  // L'ancien numéro garde ses courses, pour les passages déjà enregistrés.
  for (const id of ["UN1", "UN9"]) {
    assertEquals(
      findTrip(tt, { ...ALLER, shape_id: id }, 0, a8h(1))?.gtfs.id,
      "t1",
    );
  }
});

Deno.test("untilNight : prochaines 4 h à Paris, même le jour d'un changement d'heure", () => {
  const h = (iso: string) => untilNight(Date.parse(iso)) / 3600_000;
  assertEquals(h("2026-12-24T01:00:00Z"), 2); // 2 h
  assertEquals(h("2026-12-24T03:00:00Z"), 24); // 4 h pile : demain
  assertEquals(h("2026-12-23T21:30:00Z"), 5.5); // 22 h 30
  assertEquals(h("2027-03-27T21:00:00Z"), 5); // 22 h, la nuit est plus courte d'une heure
});

Deno.test("cutPath : la partie du tracé entre deux arrêts, la bonne s'il repasse au même endroit", () => {
  // Aller-retour vers l'est, puis vers le nord.
  const p = (lat: number, lng: number) => ({ lat, lng });
  const m = measure([p(47, 6), p(47, 6.02), p(47, 6), p(47.01, 6)]);
  const cut = (...xs: { lat: number; lng: number }[]) =>
    cutPath(m, xs).map((x) => [x.lat, x.lng].map((v) => +Number(v).toFixed(4)));
  assertEquals(cut(p(47, 6.005), p(47, 6.015)), [[47, 6.005], [47, 6.015]]);
  assertEquals(cut(p(47, 6.01), p(47.005, 6)), [
    [47, 6.01],
    [47, 6],
    [47.005, 6],
  ]);
  // Boucle de 750 m avant de revenir au terminus, desservie par l'arrêt du coin : la partie en fait le tour.
  const boucle = measure([
    p(47, 6),
    p(47, 6.02),
    p(47.002, 6.02),
    p(47.002, 6.022),
    p(47, 6.022),
    p(47, 6.02),
  ]);
  const tour = [p(47, 6), p(47, 6.022), p(47, 6.02)];
  assert(cutPath(boucle, tour).some((x) => x.lng === 6.022));
  const ailleurs = [p(48, 6), p(48, 6.01)];
  assertEquals(cutPath(m, ailleurs), ailleurs);
});

Deno.test("blockTrip : un bus en retard garde sa course, que findTrip prend pour la suivante", async () => {
  const tt = await horaires();
  // V1 est passé à l'heure en a, puis a pris 5 min de retard : à 8 h 07 en b, V2 (8 h 09) est plus proche.
  const passes = [passage("a", 0), passage("b", 7)];
  assertEquals(findTrip(tt, ALLER, 556, a8h(7))!.gtfs.dep, 8 * 3600 + 7 * 60);
  assertEquals(
    blockTrip(tt, passes, "Cité Mairie", a8h(7))!.gtfs.dep,
    8 * 3600,
  );
  assertEquals(blockTrip(tt, [], "Cité Mairie", a8h(7)), null);
  assertEquals(blockTrip(tt, [passage("b", 45)], "Cité Mairie", a8h(45)), null); // aucun service si loin
  // 17 min de retard sur V2, après une course d'un autre service : la course affichée suffit. 12 min d'avance : aucune.
  const retard = [passage("c", 1, "Alpha"), passage("b", 26)];
  assertEquals(
    blockTrip(tt, retard, "Cité Mairie", a8h(26))!.gtfs.dep,
    8 * 3600 + 7 * 60,
  );
  // 24 min de retard sur V1, il affiche déjà le retour sans l'avoir commencé.
  assertEquals(
    blockTrip(tt, [passage("b", 26), passage("c", 29)], "Alpha", a8h(30))!.gtfs
      .dep,
    8 * 3600 + 15 * 60,
  );
  assertEquals(
    blockTrip(tt, [passage("b", -10)], "Cité Mairie", a8h(-10)),
    null,
  );
});

Deno.test("tripOn : la course du service voiture si elle passe par ce tracé, sinon la plus proche", async () => {
  const tt = await horaires();
  const run = blockTrip(
    tt,
    [passage("a", 0), passage("b", 7)],
    "Cité Mairie",
    a8h(7),
  )!;
  const dep = (r: typeof run | null, shape = ALLER) =>
    tripOn(tt, r, shape, 556, a8h(7))?.gtfs.dep;
  assertEquals(dep(run), 8 * 3600);
  assertEquals(dep(null), 8 * 3600 + 7 * 60);
  assertEquals(dep(run, { ...ALLER, shape_id: "UN0" }), undefined); // tracé sans horaire : pas celle d'un autre tracé
});

Deno.test("returnTrip : le retour part à l'heure prévue, ou après le demi-tour si le bus est en retard", async () => {
  const tt = await horaires(), model = emptyModel();
  const retour = (min: number, passes: ReturnType<typeof passage>[]) => {
    const t = a8h(min);
    return returnTrip(
      model,
      TRACES,
      { course: "Cité Mairie", t },
      blockTrip(tt, passes, "Cité Mairie", t),
      { shape: ALLER, along: 556, trip: findTrip(tt, ALLER, 556, t) },
    )!;
  };
  // À l'heure en b : au terminus vers 8 h 04, il y attend 8 h 15.
  const r = retour(2, [passage("b", 2)]);
  assertEquals([r.shape.shape_id, r.from], ["UN2", a8h(15)]);
  // En b à 8 h 14, 12 min de retard : 556 m à 18 km/h, 1 min de demi-tour, départ vers 8 h 17 sans autre pause.
  const tard = retour(14, [passage("a", 0), passage("a", 0), passage("b", 14)]);
  assertAlmostEquals(tard.from, a8h(14) + 111_200 + 60_000, 500);
});

Deno.test("returnTrip : au terminus, un bus non situé attend la course qu'il affiche", async () => {
  const tt = await horaires();
  const au = (min: number, course: string) =>
    returnTrip(
      emptyModel(),
      TRACES,
      { course, t: a8h(min) },
      blockTrip(tt, [passage("b", 2), passage("c", 5)], course, a8h(min)),
      null,
    );
  assertEquals(au(8, "Alpha")!.from, a8h(15));
  assertEquals(au(17, "Alpha")!.from, a8h(17)); // en retard : part au plus tôt maintenant
  assertEquals(au(40, "Alpha"), null); // jamais parti : plus en service
  assertEquals(au(8, "Alpha/Cité Mairie"), null); // suburbain
});

Deno.test("returnTrip : un bus hors de son tracé et déjà parti n'est pas remis à son départ", async () => {
  const tt = await horaires();
  const passes = [passage("a", 0), passage("b", 2)];
  const vers = (served?: string) =>
    returnTrip(
      emptyModel(),
      TRACES,
      { course: "Cité Mairie", t: a8h(3), served },
      blockTrip(tt, passes, "Cité Mairie", a8h(3)),
      null,
    );
  assertEquals(vers("b"), null); // annoncé à « a » alors qu'il y est déjà passé
  assertEquals(vers("a")!.shape.shape_id, "UN1"); // encore au départ
  assertEquals(vers()!.shape.shape_id, "UN1");
});

Deno.test("onOwnShape : sur un tronc commun, le bus va sur la variante de sa course", async () => {
  const tt = await horaires();
  const run = blockTrip(tt, [passage("b", 2)], "Cité Mairie", a8h(2));
  // Même rue que ALLER, mais la branche continue ailleurs après b.
  const autre: Shape = {
    ...ALLER,
    shape_id: "UN3",
    stops: [...ALLER.stops.slice(0, 2), { code: "z", along: 1112 }],
  };
  const located = { shape: autre, along: 600 };
  const enB = { lat: 47.6355, lng: 6.85, course: "Cité Mairie" };
  const own = onOwnShape(tt, located, run, TRACES, enB, "b");
  assertEquals(own.shape.shape_id, "UN1");
  assertAlmostEquals(own.along, 612, 2);
  // Sans course connue (très en retard), la destination affichée suffit ; inconnue de l'horaire, il reste où on l'a situé.
  const sans = (course: string) =>
    onOwnShape(tt, located, null, TRACES, { ...enB, course }, "b").shape;
  assertEquals(sans("Cité Mairie").shape_id, "UN1");
  assertEquals(sans("Dépôt"), autre);
  // À 750 m de ce tracé (déviation) : il reste où on l'a situé.
  assertEquals(
    onOwnShape(tt, located, run, TRACES, { ...enB, lng: 6.86 }, "b"),
    located,
  );
});
