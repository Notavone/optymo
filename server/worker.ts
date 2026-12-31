/// <reference lib="deno.worker" />
// Calculs lourds hors du thread principal : node:sqlite est synchrone, et une requête longue y bloquait tout le serveur
// (API et collecte). Connexion SQLite à part : en WAL, ses lectures n'attendent pas les écritures du collecteur.
import { matchSnapshot } from "../shared/accuracy.ts";
import { backtest, bucketOf, firstIndex, parisHour, summarize as summary } from "./backtest.ts";
import { bikeBacktest, serveOf, trainBikeChance, trainBikeMl } from "./bikeMl.ts";
import { loadBikeObs, trainBikeModel } from "./bikePredictor.ts";
import { bikeUse } from "./bikeStats.ts";
import { shapesFromDb } from "./collector.ts";
import { openDb } from "./db.ts";
import { loadExternal } from "./external.ts";
import { trainMl } from "./features.ts";
import { type Models, saveModels } from "./models.ts";
import { loadArrivals, trainModel } from "./predictor.ts";
import { punctuality } from "./punctuality.ts";
import { downloadRoads, matchLines, parseRoads, refreshRoads, roadsOnDisk } from "./roadMatch.ts";
import { readSuburb, saveSuburb } from "./suburb.ts";
import { type CourseCount, loadTimetable, type OurStop, parseGtfs, type Timetable } from "./timetable.ts";

const db = openDb();
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
let timetable: Timetable | null = null;

// Modèles de médianes (bus) et de profils (vélos), puis leurs corrections ML (features.ts, bikeMl.ts), pondérées par
// récence, sur les mêmes données. Enregistrés pour le prochain démarrage ; un échec d'écriture ne perd pas l'entraînement.
export function train(days: number): Models {
  const since = minutesAgo(days * 1440), now = Date.now();
  const shapes = shapesFromDb(db);
  const arrivals = loadArrivals(db, since, new Date(now).toISOString());
  const model = trainModel(arrivals, shapes);
  const ext = loadExternal(db, Date.parse(since));
  const bikeObs = loadBikeObs(db, since);
  const bikeModel = trainBikeModel(bikeObs);
  const models = {
    model,
    ml: trainMl(arrivals, shapes, timetable, ext, now),
    bikeModel,
    bikeMl: trainBikeMl(bikeObs, ext, now),
    bikeChance: trainBikeChance(bikeObs),
    at: new Date().toISOString(),
  };
  try {
    saveModels(models);
  } catch (e) {
    console.error("enregistrement des modèles :", (e as Error).message);
  }
  return models;
}

export async function refreshTimetable() {
  const stops = () => db.prepare("SELECT code, nom, lat, lng FROM stops").all() as OurStop[];
  const courses = db.prepare(
    "SELECT ligne, course, shape_id, COUNT(*) AS n FROM arrivals WHERE arrived_at > ? GROUP BY ligne, course, shape_id",
  ).all(minutesAgo(28 * 1440)) as CourseCount[];
  timetable = await loadTimetable(async (zip) => {
    // D'abord les arrêts suburbains : les horaires se rattachent aux arrêts de nos tracés.
    saveSuburb(db, await readSuburb(zip, shapesFromDb(db), stops()));
    return parseGtfs(zip, shapesFromDb(db), stops(), courses);
  }) ?? timetable;
  return timetable;
}

// Tracés de la carte recalés sur les rues OSM. Sans copie des rues, la carte garde ceux d'Optymo.
export async function alignLines() {
  const roadsAt = await refreshRoads(roadsOnDisk, downloadRoads, Date.now());
  if (roadsAt === null) return 0;
  return matchLines(db, roadsAt, async () => parseRoads(await roadsOnDisk.read()), Date.now());
}

// Backtest : testHours > 0, notés sur les N dernières heures, entraînés sur les `days` jours d'avant ;
// sinon 70 % / 30 % de la période. `optymo` : l'erreur de ses annonces sur la même période de test.
export function runBacktest(days: number, testHours: number) {
  const r = db.prepare("SELECT MIN(arrived_at) AS a, MAX(arrived_at) AS b FROM arrivals WHERE arrived_at > ?")
    .get(minutesAgo(days * 1440 + testHours * 60)) as { a: string | null; b: string | null };
  if (!r.a || !r.b) return null;
  const split = new Date(
    testHours > 0
      ? Math.max(Date.parse(r.a), Date.parse(r.b) - testHours * 3600_000)
      : Date.parse(r.a) + 0.7 * (Date.parse(r.b) - Date.parse(r.a)),
  ).toISOString();
  const optymo = accuracy(split, r.b < minutesAgo(30) ? r.b : minutesAgo(30));
  return { ...backtest(db, shapesFromDb(db), r.a, split, r.b, timetable), optymo };
}

const ML_WINDOWS = [[0.4, 0.55], [0.55, 0.7], [0.7, 1]];

/**
 * Validation du modèle ML sur 3 fenêtres de test disjointes des `days` derniers jours (entraîné sur tout ce qui précède
 * chacune) : ML, modèle de médianes et Optymo, par tranche de délai. `beats` : le ML fait au moins aussi bien que les
 * médianes en médiane et p90 sur les 3 fenêtres, et mieux sur l'une des deux, avec 30 cas au moins par fenêtre.
 */
export function validateMl(days: number) {
  const r = db.prepare("SELECT MIN(arrived_at) AS a, MAX(arrived_at) AS b FROM arrivals WHERE arrived_at > ?")
    .get(minutesAgo(days * 1440)) as { a: string | null; b: string | null };
  if (!r.a || !r.b) return null;
  const a = Date.parse(r.a), span = Date.parse(r.b) - a, shapes = shapesFromDb(db);
  type S = ReturnType<typeof summary>;
  const windows = ML_WINDOWS.map(([s, e]) => {
    const split = new Date(a + s * span).toISOString(), to = new Date(a + e * span).toISOString();
    const bt = backtest(db, shapes, r.a!, split, to, timetable, false); // sans le réseau, qui ne sert pas en direct
    const optymo = accuracy(split, to);
    const pick = (row: Record<string, unknown> | undefined) => ({ model: (row?.model ?? null) as S, ml: (row?.ml ?? null) as S });
    return {
      split, to, trees: bt.ml.trees, samples: bt.ml.samples,
      overall: { ...pick(bt.overall), optymo: optymo.overall },
      byBucket: bt.byBucket.map((row) => ({ key: row.key, ...pick(row), optymo: optymo.byBucket.find((o) => o.key === row.key) ?? null })),
      byForecast: bt.byForecast.map((row) => ({ key: row.key, ...pick(row) })), // score de confiance (`confidenceAt`)
    };
  });
  const beats = windows.every(({ trees, overall: { model: m, ml: l } }) =>
    !!m && !!l && l.n >= 30 && trees > 0 && l.median <= m.median && l.p90 <= m.p90 && (l.median < m.median || l.p90 < m.p90)
  );
  return { at: new Date().toISOString(), days, windows, beats };
}

/**
 * Même validation pour les vélos (bikeMl.ts) : persistance, profils et ML sur 3 fenêtres disjointes. `beats` : erreur
 * absolue moyenne du ML inférieure à celle des profils sur les 3 fenêtres, avec 100 prévisions au moins par fenêtre.
 * `serve` : ce qui bat l'état actuel, à servir ; `chance` : la table des chances bat « il en restera » sur les 3 fenêtres.
 */
export function validateBikeMl(days: number) {
  const obs = loadBikeObs(db, minutesAgo(days * 1440));
  if (!obs.length) return null;
  const a = obs[0].t, span = obs.at(-1)!.t - a, ext = loadExternal(db, a);
  const windows = ML_WINDOWS.map(([s, e]) => bikeBacktest(obs, ext, a, a + s * span, a + e * span));
  const beats = windows.every(({ ml, overall: { model: m, ml: l } }) => !!m && !!l && l.n >= 100 && ml.trees > 0 && l.mae < m.mae);
  const chance = windows.every((w) => w.chance.n >= 30 && w.chance.table < w.chance.now);
  return { at: new Date().toISOString(), days, windows, beats, serve: serveOf(windows), chance };
}

// Erreur des estimations Optymo : arrivée réelle (détectée par GPS) - heure annoncée, sur les annonces faites entre
// `since` et `until`. Seules les annonces relatives ("approche", "N min") à 30 min max, et dont l'issue est connue
// (heure annoncée + 30 min dépassée), sont évaluées. Lues page par page : 30 jours d'annonces prenaient 1,5 Go de mémoire.
function accuracy(since: string, until: string) {
  type Row = { stop_code: string; ligne: string; dest: string; fetched_at: string; eta_at: string };
  const rows = db.prepare(`
    SELECT stop_code, ligne, lower(destination) AS dest, fetched_at, eta_at
    FROM passages
    WHERE fetched_at > ? AND fetched_at < ? AND eta_at IS NOT NULL AND eta_at < ?
      AND (raw LIKE '%approche%' OR raw LIKE '% min%')
      AND eta_at <= strftime('%Y-%m-%dT%H:%M:%fZ', fetched_at, '+30 minutes')
    ORDER BY stop_code, fetched_at, ligne, dest, rank`)
    .iterate(since, until, minutesAgo(30)) as Iterable<Row>;

  const arrivals = new Map<string, string[]>(); // "arrêt|ligne|destination" -> heures triées
  for (const a of db.prepare(
    `SELECT stop_code, ligne, lower(course) AS dest, arrived_at FROM arrivals WHERE arrived_at > ? ORDER BY arrived_at`,
  ).iterate(new Date(Date.parse(since) - 60_000).toISOString()) as Iterable<{ stop_code: string; ligne: string; dest: string; arrived_at: string }>) {
    const key = `${a.stop_code}|${a.ligne}|${a.dest}`;
    (arrivals.get(key) ?? arrivals.set(key, []).get(key)!).push(a.arrived_at);
  }

  const groups = { all: new Map<string, number[]>(), bucket: new Map<string, number[]>(), forecast: new Map<string, number[]>(), hour: new Map<string, number[]>(), ligne: new Map<string, number[]>() };
  const add = (m: Map<string, number[]>, k: string, v: number) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  let predictions = 0, matched = 0;
  // Annonces d'une même page (arrêt, relevé, ligne, destination), associées aux passages.
  const score = (group: Row[]) => {
    const r0 = group[0];
    predictions += group.length;
    const list = arrivals.get(`${r0.stop_code}|${r0.ligne}|${r0.dest}`) ?? [];
    const since = new Date(Date.parse(r0.fetched_at) - 60_000).toISOString();
    const from = firstIndex(list, (at) => at >= since);
    const matches = matchSnapshot(group.map((r) => Date.parse(r.eta_at)), list.slice(from, from + group.length + 5).map(Date.parse));
    group.forEach((r, k) => {
      const actual = matches[k];
      if (actual === null) return;
      matched++;
      const errMin = (actual - Date.parse(r.eta_at)) / 60_000;
      // Délai réel, comme le backtest : Optymo et notre modèle sont classés de la même façon.
      add(groups.all, "all", errMin);
      add(groups.bucket, bucketOf(Math.round((actual - Date.parse(r.fetched_at)) / 60_000)), errMin);
      add(groups.forecast, bucketOf(Math.round((Date.parse(r.eta_at) - Date.parse(r.fetched_at)) / 60_000)), errMin);
      add(groups.hour, parisHour(Date.parse(r.fetched_at)), errMin);
      add(groups.ligne, r.ligne, errMin);
    });
  };
  let group: Row[] = [];
  for (const r of rows) {
    const same = group[0];
    if (same && (r.stop_code !== same.stop_code || r.fetched_at !== same.fetched_at || r.ligne !== same.ligne || r.dest !== same.dest)) {
      score(group);
      group = [];
    }
    group.push(r);
  }
  if (group.length) score(group);
  const summarize = (m: Map<string, number[]>) =>
    [...m.entries()].sort(([a], [b]) => a.localeCompare(b, "fr", { numeric: true })).map(([key, errs]) => ({ key, ...summary(errs)! }));
  return {
    predictions,
    matched,
    overall: summary(groups.all.get("all") ?? []),
    byBucket: summarize(groups.bucket),
    byForecast: summarize(groups.forecast),
    byHour: summarize(groups.hour),
    byLigne: summarize(groups.ligne),
  };
}

// Avant, l'heure des positions était tronquée à la minute (`positionTime`) : 22 % des bus semblaient en avance, contre 13 %.
const PRECISE_SINCE = "2026-12-21T22:08:00.000Z";

/**
 * Volumes par jour (UTC), totaux et trous de collecte (> 5 min sans relevé de positions) des `days` derniers jours, avec la
 * ponctualité des bus et les relevés de stations vides ou pleines. `over` : stations où l'on rend encore des vélos quand plus
 * aucune place n'est annoncée (3 retours vus au moins). Le maximum ne suffit pas : 11 vélos pour 10 places à Laurencie, sans un
 * seul retour une fois pleine.
 */
export function counts(days: number) {
  const since = minutesAgo(days * 1440);
  const perDay = (table: string, col: string) =>
    db.prepare(`SELECT substr(${col}, 1, 10) AS day, COUNT(*) AS n FROM ${table} WHERE ${col} > ? GROUP BY day`)
      .all(since) as { day: string; n: number }[];
  const total = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  const fetches = db.prepare("SELECT DISTINCT fetched_at AS t FROM positions WHERE fetched_at > ? ORDER BY t").all(since) as { t: string }[];
  const gaps: { from: string; to: string }[] = [];
  for (let i = 1; i < fetches.length; i++) {
    const from = fetches[i - 1].t, to = fetches[i].t;
    if (Date.parse(to) - Date.parse(from) > 5 * 60_000) gaps.push({ from, to });
  }
  return {
    totals: { positions: total("positions"), passages: total("passages"), arrivals: total("arrivals") },
    gaps,
    perDay: {
      positions: perDay("positions", "fetched_at"),
      passages: perDay("passages", "fetched_at"),
      arrivals: perDay("arrivals", "arrived_at"),
    },
    punctuality: punctuality(
      loadArrivals(db, since > PRECISE_SINCE ? since : PRECISE_SINCE, new Date().toISOString()),
      shapesFromDb(db),
      timetable,
    ),
    bikes: db.prepare(`
      SELECT substr(b.fetched_at, 1, 10) AS day, s.nom, MAX(b.available) AS max, MAX(b.capacity) AS capacity, COUNT(*) AS n, SUM(b.available = 0) AS empty,
        SUM(b.available >= b.capacity AND b.available > 0) AS full
      FROM bike_status b JOIN bike_stations s ON s.code = b.station_code WHERE b.fetched_at > ? GROUP BY day, s.code`)
      .all(since) as { day: string; nom: string; max: number; capacity: number; n: number; empty: number; full: number }[],
    bikeUse: bikeUse(db, since),
    over: (db.prepare(`
      SELECT station_code AS code FROM (
        SELECT station_code, available, fetched_at, LAG(available) OVER w AS v0, LAG(capacity) OVER w AS cap0, LAG(fetched_at) OVER w AS t0
        FROM bike_status WHERE fetched_at > ? WINDOW w AS (PARTITION BY station_code ORDER BY fetched_at)
      ) WHERE v0 >= cap0 AND available > v0 AND julianday(fetched_at) - julianday(t0) < 10.0 / 1440
      GROUP BY station_code HAVING COUNT(*) >= 3`).all(since) as { code: string }[]).map((r) => r.code),
  };
}

const jobs: Record<string, (...args: never[]) => unknown> = { counts, train, refreshTimetable, alignLines, runBacktest, validateMl, validateBikeMl };

// Une erreur est renvoyée à l'appelant au lieu de tuer le worker.
self.onmessage = async ({ data: { id, kind, args } }: MessageEvent<{ id: number; kind: string; args: never[] }>) => {
  try {
    self.postMessage({ id, result: await jobs[kind](...args) });
  } catch (e) {
    self.postMessage({ id, error: (e as Error).message });
  }
};
