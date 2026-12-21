import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import type { Shape } from "./collector.ts";
import { emptyExternal, parseTrafficFeed } from "./external.ts";
import { emptyMl, FEATURES, lastMean, mlFactor, paceIndex, scheduleDelay, segmentFeatures, windowMean } from "./features.ts";
import { predictGbm, trainGbm } from "./ml.ts";
import { emptyModel, predict } from "./predictor.ts";

// Générateur pseudo-aléatoire déterministe.
const rng = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

Deno.test("trainGbm apprend une marche, valeurs manquantes comprises", () => {
  const r = rng(1);
  const X: number[][] = [], y: number[] = [];
  for (let i = 0; i < 3000; i++) {
    const x0 = r(), x1 = r() < 0.3 ? NaN : r(); // x1 : bruit, souvent manquant
    X.push([x0, x1]);
    y.push((x0 > 0.5 ? 0.3 : -0.3) + (r() - 0.5) * 0.1);
  }
  const { model, validLoss, baseLoss } = trainGbm(X, y, y.map(() => 1), y.map((_, i) => i));
  assert(model.trees.length > 0);
  assert(validLoss! < baseLoss!);
  assertAlmostEquals(predictGbm(model, [0.9, NaN]), 0.3, 0.05);
  assertAlmostEquals(predictGbm(model, [0.1, 0.5]), -0.3, 0.05);
});

Deno.test("trainGbm reste quasi nul sur du bruit pur", () => {
  const r = rng(2);
  const X = Array.from({ length: 2000 }, () => [r(), r()]);
  const y = X.map(() => (r() - 0.5) * 0.2);
  const { model } = trainGbm(X, y, y.map(() => 1), y.map((_, i) => i));
  for (const x of [[0.1, 0.1], [0.9, 0.9], [0.5, NaN]]) assert(Math.abs(predictGbm(model, x)) < 0.03);
});

Deno.test("trainGbm sans assez de données renvoie un modèle vide", () => {
  assertEquals(trainGbm([[1]], [1], [1], [0]).model.trees.length, 0);
});

const min = 60_000;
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
  shape_id: "S", ligne: "1", path: [{ lat: 47.63, lng: 6.85 }, { lat: 47.65, lng: 6.85 }],
  stops: [{ code: "a", along: 0 }, { code: "b", along: 500 }, { code: "c", along: 1000 }],
};

Deno.test("scheduleDelay interpole l'horaire entre arrêts horaires", () => {
  const trip = { times: new Map([["a", { arr: 0, dep: 0, first: true }], ["c", { arr: 10 * min, dep: 10 * min, first: false }]]) };
  assertAlmostEquals(scheduleDelay(trip, shape, 500, 7 * min), 2); // horaire à mi-chemin : 5 min, bus à 7 min
  assert(Number.isNaN(scheduleDelay(null, shape, 500, 0)));
});

Deno.test("segmentFeatures : une valeur par variable, météo et perturbations lues", () => {
  const t = Date.parse("2026-12-21T08:00:00Z");
  const ext = emptyExternal();
  ext.weather.set(Math.floor(t / 3600_000), [1.5, 0, 3]);
  ext.disruptions.push({ kind: "info", label: "Travaux", lignes: ["1"], shape: null, stop: null, from: t - min, to: t + min });
  ext.holidays.add("2026-12-21");
  const x = segmentFeatures({ model: emptyModel(), pace: paceIndex([]), ext }, shape, 0, t, t, { bus: "b", delay: 1 });
  assertEquals(x.length, FEATURES.length);
  const at = (f: (typeof FEATURES)[number]) => x[FEATURES.indexOf(f)];
  assertEquals([at("heure"), at("pluie"), at("ferie"), at("perturbation_ligne"), at("retard_horaire")], [9, 1.5, 1, 1, 1]);
});

Deno.test("predict applique le facteur ML à chaque segment ; modèle ML vide = pas de facteur", () => {
  const t = Date.parse("2026-12-21T08:00:00Z");
  const base = predict(emptyModel(), shape, 0, t, 2)!.eta - t;
  const doubled = predict(emptyModel(), shape, 0, t, 2, null, () => 2)!.eta - t;
  assertAlmostEquals(doubled, 2 * base, 1);
  assertEquals(mlFactor(emptyMl(), { model: emptyModel(), pace: paceIndex([]), ext: emptyExternal() }, shape, 0, t, "b", null), undefined);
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
