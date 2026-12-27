import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { backtest } from "./backtest.ts";
import type { Shape } from "./collector.ts";
import { openDb } from "./db.ts";
import { emptyExternal } from "./external.ts";
import { nnFactor, paceIndex } from "./features.ts";
import { seeded } from "./ml.ts";
import { backprop, emptyNn, initNn, predictNn, trainNn } from "./nn.ts";
import { emptyModel } from "./predictor.ts";

const ones = (n: number) => Array(n).fill(1);
const ranks = (n: number) => Array.from({ length: n }, (_, i) => i);

Deno.test("nn : le gradient calculé est celui mesuré en bougeant chaque poids", () => {
  const r = seeded(3);
  const X = ranks(20).map((i) => [r(), i % 3 ? r() : NaN, 7]);
  const ids = ranks(20).map((i) => [`l${i % 2}`, `s${i % 5}`]);
  const net = initNn(X, ids, ranks(20), [2, 3], r);
  // Sortie initialisée à 0 : sans ces poids, aucun gradient n'atteindrait les couches d'avant.
  for (let k = 1; k <= 17; k++) net.theta[net.theta.length - k] = r() - 0.5;
  for (const i of [0, 1, 2]) {
    const x = X[i], id = i === 2 ? ["l0", "inconnu"] : ids[i];
    const G = new Float64Array(net.theta.length);
    backprop(net, x, id, (out) => 2 * out, G); // perte = sortie²
    let nonZero = 0;
    for (let k = 0; k < G.length; k++) {
      const kept = net.theta[k], e = 1e-5;
      net.theta[k] = kept + e;
      const up = predictNn(net, x, id) ** 2;
      net.theta[k] = kept - e;
      const down = predictNn(net, x, id) ** 2;
      net.theta[k] = kept;
      assertAlmostEquals(G[k], (up - down) / (2 * e), 1e-5);
      if (G[k]) nonZero++;
    }
    assert(nonZero > 100);
  }
});

Deno.test("trainNn apprend une marche, l'effet d'un identifiant et les valeurs manquantes", () => {
  const r = seeded(1);
  const X: number[][] = [], ids: string[][] = [], y: number[] = [];
  for (let i = 0; i < 6000; i++) {
    const x0 = r(), x1 = r() < 0.3 ? NaN : r(), id = r() < 0.5 ? "a" : "b";
    X.push([x0, x1]), ids.push([id]);
    y.push(
      (x0 > 0.5 ? 0.2 : -0.2) + (id === "a" ? 0.1 : -0.1) +
        (Number.isNaN(x1) ? 0.1 : 0) + (r() - 0.5) * 0.1,
    );
  }
  const { net, validLoss, baseLoss } = trainNn(
    X,
    ids,
    y,
    ones(6000),
    ranks(6000),
    [2],
  );
  assert(validLoss! < baseLoss! / 4);
  assertAlmostEquals(predictNn(net, [0.9, 0.5], ["a"]), 0.3, 0.06);
  assertAlmostEquals(predictNn(net, [0.9, 0.5], ["b"]), 0.1, 0.06);
  assertAlmostEquals(predictNn(net, [0.1, NaN], ["b"]), -0.2, 0.06);
  // Jamais vu : entre les deux.
  assertAlmostEquals(predictNn(net, [0.9, 0.5], ["c"]), 0.2, 0.12);
});

Deno.test("trainNn reste quasi nul sur du bruit pur, et ignore une variable constante à l'entraînement", () => {
  const r = seeded(2);
  const X = ranks(3000).map(() => [r(), 0]);
  const ids = X.map(() => ["a"]);
  const y = X.map(() => (r() - 0.5) * 0.2);
  const { net } = trainNn(X, ids, y, ones(3000), ranks(3000), [2]);
  assert(Math.abs(predictNn(net, [0.5, 0], ["a"])) < 0.03);
  const init = initNn(X, ids, ranks(3000), [2], r);
  init.theta.fill(0.1);
  // Neige jamais vue, ou absente alors qu'elle était toujours connue : aucun effet.
  for (const v of [5, NaN]) {
    assertEquals(
      predictNn(init, [0.5, v], ["a"]),
      predictNn(init, [0.5, 0], ["a"]),
    );
  }
});

Deno.test("réseau vide : pas de facteur, et pas d'entraînement sans échantillon", () => {
  assertEquals(trainNn([], [], [], [], [], [4, 8]).net, emptyNn());
  const ctx = {
    model: emptyModel(),
    pace: paceIndex([]),
    delays: new Map(),
    ext: emptyExternal(),
  };
  assertEquals(nnFactor([emptyNn()], ctx, {} as never, 0, "b"), undefined);
});

Deno.test("backtest : corrections vides (un seul jour appris) = mêmes chiffres que les médianes à l'allure récente", () => {
  const km = 1000 / 111_195; // en degrés de latitude
  const shape: Shape = {
    shape_id: "UN1",
    ligne: "1",
    path: [{ lat: 47, lng: 6.85 }, { lat: 47 + 10 * km, lng: 6.85 }],
    stops: ranks(11).map((i) => ({ code: `s${i}`, along: 1000 * i })),
    ends: ["A", "B"],
  };
  const db = openDb(":memory:");
  const pos = db.prepare(
    "INSERT INTO positions (pupitre, ligne, course, horodate, lat, lng, fetched_at) VALUES (?, '1', 'B', ?, ?, 6.85, ?)",
  );
  const arr = db.prepare(
    "INSERT INTO arrivals (pupitre, ligne, course, shape_id, stop_code, arrived_at) VALUES (?, '1', 'B', 'UN1', ?, ?)",
  );
  const iso = (t: number) => new Date(t).toISOString();
  const start = Date.parse("2026-12-21T08:00:00Z"), min = 60_000;
  // Un bus toutes les 10 min : 2 min par arrêt pendant 3 h, puis 3,5 min.
  for (let b = 0; b < 30; b++) {
    const t0 = start + b * 10 * min, pace = b < 18 ? 2 : 3.5;
    for (let i = 0; i <= 10; i++) {
      const t = t0 + i * pace * min;
      arr.run(`p${b}`, `s${i}`, iso(t));
      if (i < 10) {
        pos.run(`p${b}`, iso(t + min), 47 + (i + 1 / pace) * km, iso(t + min));
      }
    }
  }
  const r = backtest(
    db,
    new Map([["UN1", shape]]),
    iso(start),
    iso(start + 180 * min),
    iso(start + 330 * min),
  );
  db.close();
  assertEquals([r.ml.trees, r.nn?.map((n) => n.epochs)], [0, [0, 0, 0]]);
  const { model, ml, nn } = r.overall as Record<string, unknown>;
  assert(model);
  assertEquals(ml, model);
  assertEquals(nn, model);
  // Prévus à moins de 30 min mais passés après : comptés par attente prévue seulement.
  const count = (rows: unknown) =>
    (rows as { model: { n: number } }[]).reduce((s, r) => s + r.model.n, 0);
  assertEquals(count(r.byBucket), (model as { n: number }).n);
  assert(count(r.byForecast) > count(r.byBucket));
});
