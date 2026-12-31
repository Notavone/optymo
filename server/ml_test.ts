import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import {
  BIKE_FEATURES,
  bikeBacktest,
  bikeFeatures,
  bikeSeries,
  chanceOf,
  emptyBikeMl,
  forecastBikesMl,
  serveOf,
  trainBikeChance,
  valueAt,
} from "./bikeMl.ts";
import { trainBikeModel } from "./bikePredictor.ts";
import type { Shape } from "./collector.ts";
import { emptyExternal, parseTrafficFeed } from "./external.ts";
import {
  delayAt,
  delayIndex,
  emptyMl,
  FEATURES,
  lastMean,
  mlFactor,
  paceFactor,
  paceIndex,
  segmentFeatures,
  trainMl,
  windowMean,
} from "./features.ts";
import { predictGbm, seeded, trainGbm } from "./ml.ts";
import { emptyModel, predict } from "./predictor.ts";
import type { Timetable } from "./timetable.ts";

Deno.test("seeded ne boucle pas pendant l'apprentissage", () => {
  const r = seeded(12345);
  assertEquals(new Set(Array.from({ length: 100_000 }, r)).size, 100_000);
});

Deno.test("trainGbm apprend une marche, valeurs manquantes comprises", () => {
  const r = seeded(1);
  const X: number[][] = [], y: number[] = [];
  for (let i = 0; i < 3000; i++) {
    const x0 = r(), x1 = r() < 0.3 ? NaN : r(); // x1 : bruit, souvent manquant
    X.push([x0, x1]);
    y.push((x0 > 0.5 ? 0.3 : -0.3) + (r() - 0.5) * 0.1);
  }
  const { model, validLoss, baseLoss } = trainGbm(
    X,
    y,
    y.map(() => 1),
    y.map((_, i) => i),
  );
  assert(model.trees.length > 0);
  assert(validLoss! < baseLoss!);
  assertAlmostEquals(predictGbm(model, [0.9, NaN]), 0.3, 0.05);
  assertAlmostEquals(predictGbm(model, [0.1, 0.5]), -0.3, 0.05);
});

Deno.test("trainGbm reste quasi nul sur du bruit pur", () => {
  const r = seeded(2);
  const X = Array.from({ length: 2000 }, () => [r(), r()]);
  const y = X.map(() => (r() - 0.5) * 0.2);
  const { model } = trainGbm(X, y, y.map(() => 1), y.map((_, i) => i));
  for (const x of [[0.1, 0.1], [0.9, 0.9], [0.5, NaN]]) {
    assert(Math.abs(predictGbm(model, x)) < 0.03);
  }
});

Deno.test("trainGbm sans assez de données renvoie un modèle vide", () => {
  assertEquals(trainGbm([[1]], [1], [1], [0]).model.trees.length, 0);
});

const min = 60_000;
Deno.test("paceFactor : 5 derniers passages de l'heure mêlés à la durée habituelle, seulement au-delà de 5 min", () => {
  const shape = {
    shape_id: "UN1",
    ligne: "1",
    path: [],
    stops: ["a", "b", "c"].map((code, i) => ({ code, along: 500 * i })),
  } as unknown as Shape;
  const lent = (end: number, x = 2) => ({
    end: end * min,
    key: "a|b",
    ligne: "2", // une autre ligne sur le même segment compte aussi
    bus: "z",
    lr: Math.log(x),
  });
  const f = (ends: ReturnType<typeof lent>[], i = 0, dans = 10) =>
    paceFactor(paceIndex(ends), shape, 100 * min)(i, (100 + dans) * min);
  assertAlmostEquals(f([lent(80), lent(90), lent(95)]), 1.5, 1e-9); // (3 × 1 + 3 × 2) / 6
  assertEquals(f([lent(80)], 0, 4), 1); // à moins de 5 min
  assertEquals(f([lent(80)], 1), 1); // segment sans passage
  assertEquals(f([lent(30), lent(101)]), 1); // trop ancien, ou pas encore connu
  const six = [70, 75, 80, 85, 90, 95].map((t, k) => lent(t, k ? 2 : 0.5));
  assertAlmostEquals(f(six), 13 / 8, 1e-9); // le sixième est ignoré
});

Deno.test("windowMean et lastMean : fenêtres glissantes sans regarder l'avenir", () => {
  const ix = paceIndex([
    { end: 10 * min, key: "k", ligne: "1", bus: "b", lr: 0.2 },
    { end: 20 * min, key: "k", ligne: "1", bus: "b", lr: 0.4 },
    { end: 30 * min, key: "k", ligne: "1", bus: "c", lr: 0.6 },
  ]);
  assertAlmostEquals(windowMean(ix, "s|k", 25 * min, 15 * min), 0.4); // seul le 2e est dans ]10, 25]
  assertAlmostEquals(windowMean(ix, "l|1", 30 * min, 30 * min), 0.4);
  assert(Number.isNaN(windowMean(ix, "net", 30 * min, 30 * min, 5))); // trop peu d'observations
  assertAlmostEquals(lastMean(ix, "b|b", 25 * min), 0.3);
  assert(Number.isNaN(lastMean(ix, "b|b", 5 * min)));
});

// Tracé droit, arrêts tous les 500 m.
const shape: Shape = {
  shape_id: "S",
  ligne: "1",
  path: [{ lat: 47.63, lng: 6.85 }, { lat: 47.65, lng: 6.85 }],
  stops: [{ code: "a", along: 0 }, { code: "b", along: 500 }, {
    code: "c",
    along: 1000,
  }],
  ends: ["A", "C"],
};

Deno.test("delayIndex et delayAt : un bus en retard de 8 min le reste sur la course suivante", () => {
  const day = "2026-12-21";
  const at = (hms: string) => Date.parse(`${day}T${hms}+01:00`);
  // Deux courses à 10 min d'écart, à 8 h et 8 h 10 (secondes depuis minuit, jour de service).
  const tt: Timetable = {
    stops: [],
    trips: new Map([["S", [
      {
        id: "",
        ligne: "1",
        trace: "S",
        seq: new Int32Array(),
        service: "S1",
        shape_id: "S",
        course: "C",
        dep: 28800,
        end: 29400,
        times: new Map([["a", { arr: 28800, dep: 28800, first: true }], ["c", {
          arr: 29400,
          dep: 29400,
          first: false,
        }]]),
      },
      {
        id: "",
        ligne: "1",
        trace: "S",
        seq: new Int32Array(),
        service: "S1",
        shape_id: "S",
        course: "C",
        dep: 29400,
        end: 30000,
        times: new Map([["a", { arr: 29400, dep: 29400, first: true }], ["c", {
          arr: 30000,
          dep: 30000,
          first: false,
        }]]),
      },
    ]]]),
    blocks: [],
    calendar: [{
      service_id: "S1",
      monday: "1",
      tuesday: "1",
      wednesday: "1",
      thursday: "1",
      friday: "1",
      saturday: "1",
      sunday: "1",
      start_date: "20260101",
      end_date: "20261231",
    }],
    dates: [],
    active: new Map(),
  };
  const pass = (stop_code: string, hms: string) => ({
    pupitre: "p1",
    course: "C",
    shape_id: "S",
    stop_code,
    t: at(hms),
  });
  // Passe a à l'heure (8 h), puis c à 8 h 18 : 8 min de retard sur la course de 8 h, pas 2 min d'avance sur celle de 8 h 10.
  const ix = delayIndex(
    [pass("a", "08:00:00"), pass("c", "08:18:00")],
    new Map([["S", shape]]),
    tt,
  );
  assertAlmostEquals(delayAt(ix, "p1|C", at("08:00:30")), 0, 1e-6);
  assertAlmostEquals(delayAt(ix, "p1|C", at("08:19:00")), 8, 1e-6);
  assert(Number.isNaN(delayAt(ix, "p1|C", at("07:59:00")))); // avant le premier passage
  assert(Number.isNaN(delayAt(ix, "p9|C", at("08:19:00")))); // bus inconnu
});

Deno.test("trainGbm : seuils à mi-chemin entre valeurs distinctes", () => {
  // x ne vaut que 0 ou 5 : une valeur entre les deux ne doit pas tomber d'un côté du seuil.
  const X: number[][] = [], y: number[] = [];
  for (let i = 0; i < 400; i++) {
    (X.push([i % 2 ? 5 : 0]), y.push(i % 2 ? 0.3 : -0.3));
  }
  const { model } = trainGbm(X, y, y.map(() => 1), y.map((_, i) => i));
  assert(model.trees.length > 0);
  assertEquals(predictGbm(model, [1]), predictGbm(model, [0]));
  assertEquals(predictGbm(model, [4]), predictGbm(model, [5]));
});

Deno.test("segmentFeatures : une valeur par variable, météo et perturbations lues", () => {
  const t = Date.parse("2026-12-21T08:00:00Z");
  const ext = emptyExternal();
  ext.weather.set(Math.floor(t / 3600_000), [1.5, 0, 3]);
  ext.disruptions.push({
    kind: "info",
    label: "Travaux",
    lignes: ["1"],
    shape: null,
    stop: null,
    from: t - min,
    to: t + min,
  });
  ext.disruptions.push({ ...ext.disruptions[0], kind: "panne" }); // ignorée
  ext.holidays.add("2026-12-21");
  const x = segmentFeatures(
    { model: emptyModel(), pace: paceIndex([]), delays: new Map(), ext },
    shape,
    0,
    t,
    t,
    { bus: "b", delay: 1 },
  );
  assertEquals(x.length, FEATURES.length);
  const at = (f: (typeof FEATURES)[number]) => x[FEATURES.indexOf(f)];
  assertEquals([
    at("heure"),
    at("pluie"),
    at("ferie"),
    at("perturbation_ligne"),
    at("retard_horaire"),
  ], [9, 1.5, 1, 1, 1]);
});

Deno.test("predict applique le facteur ML à chaque segment ; modèle ML vide = pas de facteur", () => {
  const t = Date.parse("2026-12-21T08:00:00Z");
  const base = predict(emptyModel(), shape, 0, t, 2)!.eta - t;
  const doubled = predict(emptyModel(), shape, 0, t, 2, null, () => 2)!.eta - t;
  assertAlmostEquals(doubled, 2 * base, 1);
  assertEquals(
    mlFactor(
      emptyMl(),
      {
        model: emptyModel(),
        pace: paceIndex([]),
        delays: new Map(),
        ext: emptyExternal(),
      },
      shape,
      t,
      "b",
    ),
    undefined,
  );
});

Deno.test("parseTrafficFeed lit titre et lignes du flux Optymo", () => {
  // Extrait réel de www.optymo.fr/infos_trafic/feed
  const xml = `<item>
		<title>Travaux occasionnant du retard</title>
		<link>https://www.optymo.fr/infos_trafic/travaux-occasionnant-retard/</link>
		<description><![CDATA[ <div class="info-lignes"> Lignes : <strong>
		21,22,23,24,26,62,66		</strong> </div> ]]></description>
		<guid isPermaLink="false">https://www.optymo.fr/?post_type=infos_trafic&#038;p=11446</guid>
		</item>`;
  assertEquals(parseTrafficFeed(xml), [{
    ref: "https://www.optymo.fr/?post_type=infos_trafic&p=11446",
    label: "Travaux occasionnant du retard",
    lignes: ["21", "22", "23", "24", "26", "62", "66"],
  }]);
});

// Vélos (bikeMl.ts).
const bikeObs = (days: number, f: (t: number) => number) => {
  const t0 = Date.parse("2026-12-14T00:00:00Z"), out = [];
  for (let t = t0; t < t0 + days * 86_400_000; t += 2 * min) {
    out.push({ station_code: "A", t, available: f(t), capacity: 20 });
  }
  return out;
};

Deno.test("valueAt : relevé le plus proche à ±3 min, sinon NaN", () => {
  const s = bikeSeries([{ station_code: "A", t: 0, available: 5 }, {
    station_code: "A",
    t: 10 * min,
    available: 8,
  }]).get("A");
  assertEquals(valueAt(s, 2 * min), 5);
  assertEquals(valueAt(s, 9 * min), 8);
  assert(Number.isNaN(valueAt(s, 5 * min)));
});

Deno.test("bikeFeatures : une valeur par variable ; modèle ML vide = prévision des profils", () => {
  const obs = bikeObs(1, () => 7);
  const m = trainBikeModel(obs), series = bikeSeries(obs), t = obs.at(-1)!.t;
  const { base, x } = bikeFeatures(
    m,
    series,
    emptyExternal(),
    "A",
    7,
    20,
    t,
    30,
  );
  assertEquals(x.length, BIKE_FEATURES.length);
  assertEquals(x[BIKE_FEATURES.indexOf("tendance_15")], 0);
  assertEquals(
    forecastBikesMl(
      emptyBikeMl(),
      m,
      series,
      emptyExternal(),
      "A",
      7,
      20,
      t,
      30,
    ),
    base,
  );
});

Deno.test("bikeBacktest : station constante, toutes les prévisions exactes", () => {
  const obs = bikeObs(4, () => 7);
  const a = obs[0].t, b = obs.at(-1)!.t;
  const r = bikeBacktest(obs, emptyExternal(), a, a + 0.7 * (b - a), b);
  assert(r.overall.model!.n > 100);
  for (const k of ["persistence", "model", "ml"] as const) {
    assertEquals(r.overall[k]!.mae, 0);
  }
});

Deno.test("serveOf : l'état actuel, sauf si un modèle fait mieux sur toutes les fenêtres", () => {
  const w = (persistence: number, model: number, ml: number, n = 100) => {
    const row = (mae: number) => ({ n, mae });
    return {
      ml: { trees: 1 },
      overall: { persistence: row(persistence), model: row(model), ml: row(ml) },
    } as unknown as ReturnType<typeof bikeBacktest>;
  };
  assertEquals(serveOf([]), "now");
  assertEquals(serveOf([w(0.4, 0.6, 0.5), w(0.4, 0.6, 0.5)]), "now"); // le ML ne bat que les profils
  assertEquals(serveOf([w(0.4, 0.3, 0.2), w(0.4, 0.3, 0.2)]), "ml");
  assertEquals(serveOf([w(0.4, 0.3, 0.2), w(0.4, 0.3, 0.5)]), "model");
  assertEquals(serveOf([w(0.4, 0.3, 0.2), w(0.4, 0.5, 0.5)]), "now");
  assertEquals(serveOf([w(0.4, 0.3, 0.2, 99)]), "now");
});

Deno.test("trainBikeChance : part des cas où il reste un vélo une heure plus tard", () => {
  const of = (code: string, f: (t: number) => number) =>
    bikeObs(2, f).map((o) => ({ ...o, station_code: code }));
  // A garde son vélo ; B se vide une heure après chaque retour, donc 1 vélo y annonce toujours 0.
  const m = trainBikeChance([
    ...of("A", () => 1),
    ...of("B", (t) => (Math.floor(t / 3600_000) % 2 ? 0 : 1)),
  ]);
  const [a, b, unknown] = ["A", "B", "Z"].map((c) => chanceOf(m, c, 1)!);
  assert(a > 0.95 && b < 0.2, `${a} ${b}`);
  assert(b < unknown && unknown < a); // station jamais vue : celle de toutes les stations
  assertEquals(chanceOf(m, "A", 0), null);
  assertEquals(chanceOf(m, "A", 4), null);
});

Deno.test("trainBikeMl apprend une remontée régulière que les profils ignorent", () => {
  // Chaque heure, la station se vide à 0 puis gagne 1 vélo toutes les 4 min : à +15 min il y en a ~4 de plus.
  const obs = bikeObs(
    8,
    (t) => Math.min(15, Math.floor((t % 3600_000) / (4 * min))),
  );
  const a = obs[0].t, b = obs.at(-1)!.t;
  const r = bikeBacktest(obs, emptyExternal(), a, a + 0.75 * (b - a), b);
  assert(r.ml.trees > 0);
  assert(r.byHorizon[0].ml!.mae < r.byHorizon[0].model!.mae);
});

Deno.test("trainMl : pas d'échantillon sans historique hors du jour, puis des échantillons dès 2 jours", () => {
  // Un bus par quart d'heure, a -> b -> c en 1 min par segment.
  const arrivals = (days: number) => {
    const t0 = Date.parse("2026-12-14T06:00:00Z"), out = [];
    for (let d = 0; d < days; d++) {
      for (let k = 0; k < 40; k++) {
        const t = t0 + d * 86_400_000 + k * 15 * min;
        for (const [j, stop_code] of ["a", "b", "c"].entries()) {
          out.push({
            pupitre: `p${k}`,
            course: "X",
            shape_id: "S",
            stop_code,
            t: t + j * min,
          });
        }
      }
    }
    return out.sort((x, y) => x.pupitre.localeCompare(y.pupitre) || x.t - y.t);
  };
  const shapes = new Map([["S", shape]]);
  assertEquals(
    trainMl(arrivals(1), shapes, null, emptyExternal(), Date.now()).samples,
    0,
  );
  assert(
    trainMl(arrivals(2), shapes, null, emptyExternal(), Date.now()).samples > 0,
  );
});
