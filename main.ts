import express from "express";
import { blendWithOptymo, matchSnapshot, stillDelay } from "./accuracy.ts";
import { backtest, bucketOf, parisHour, summarize as summary } from "./backtest.ts";
import { listDefects, reportDefect, voteDefect } from "./bikeDefects.ts";
import { forecastBikes, loadBikeObs, profileAt, trainBikeModel } from "./bikePredictor.ts";
import { type Shape, startCollector } from "./collector.ts";
import { openDb } from "./db.ts";
import { projectOnPath } from "./geoUtils.ts";
import { loadArrivals, nextStopIndex, predict, trainModel } from "./predictor.ts";
import { findTrip, loadTimetable, type Timetable } from "./timetable.ts";

const db = openDb();
const { recordStop, shapesByLine } = startCollector(db);
const app = express();
app.use(express.json());

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const shapesById = () => new Map([...shapesByLine.values()].flat().map((s) => [s.shape_id, s]));

// Modèle réentraîné toutes les 10 min sur les 28 derniers jours.
const TRAIN_DAYS = 28;
const train = () => trainModel(loadArrivals(db, minutesAgo(TRAIN_DAYS * 1440), new Date().toISOString()), shapesById());
const trainBikes = () => trainBikeModel(loadBikeObs(db, minutesAgo(TRAIN_DAYS * 1440)));
let model = train();
let bikeModel = trainBikes();
let modelAt = new Date().toISOString();
// Horaires théoriques (GTFS), rechargés chaque jour ; sans eux le modèle ignore seulement les attentes à l'horaire.
let timetable: Timetable | null = null;
const refreshTimetable = async () => {
  const stops = db.prepare("SELECT code, lat, lng FROM stops").all() as { code: string; lat: number; lng: number }[];
  timetable = await loadTimetable(shapesById(), stops) ?? timetable;
};
refreshTimetable();
setInterval(refreshTimetable, 24 * 3600_000);
setInterval(() => {
  model = train();
  bikeModel = trainBikes();
  modelAt = new Date().toISOString();
}, 10 * 60_000);

// Dernière position de chaque bus actif + la précédente (pour le cap).
app.get("/api/bus", (_, res) => {
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY pupitre ORDER BY horodate DESC) AS rn
      FROM positions WHERE horodate > ?
    ) WHERE rn <= 2 ORDER BY pupitre, rn`).all(minutesAgo(10)) as Record<string, unknown>[];
  const bus = new Map<unknown, Record<string, unknown>>();
  for (const r of rows) {
    if (r.rn === 1) bus.set(r.pupitre, { ...r, prev: null });
    else if (bus.has(r.pupitre)) bus.get(r.pupitre)!.prev = { lat: r.lat, lng: r.lng, horodate: r.horodate };
  }
  res.json([...bus.values()].map(({ rn: _rn, ...b }) => b));
});

// Stations e-VLS et leur dernier état connu.
const BIKES_SQL = `
  SELECT s.code, s.nom, s.lat, s.lng, b.available, b.capacity, b.updated_at
  FROM bike_stations s
  LEFT JOIN bike_status b ON b.rowid = (
    SELECT rowid FROM bike_status WHERE station_code = s.code ORDER BY fetched_at DESC LIMIT 1)`;
type BikeRow = { code: string; nom: string; available: number | null; capacity: number | null; updated_at: string | null };

app.get("/api/bikes", (_, res) => {
  res.json(db.prepare(`${BIKES_SQL} ORDER BY s.nom`).all());
});

// Prévision : état actuel, +15/+30/+60 min et profil habituel des 24 prochaines heures.
app.get("/api/bikes/:code/forecast", (req, res) => {
  const s = db.prepare(`${BIKES_SQL} WHERE s.code = ?`).get(req.params.code) as BikeRow | undefined;
  if (!s) {
    res.status(404).json({ error: "station inconnue" });
    return;
  }
  const now = Date.now();
  const hour = now - now % 3600_000;
  res.json({
    current: s.available === null ? null : { available: s.available, capacity: s.capacity, updated_at: s.updated_at },
    forecasts: s.available === null ? [] : [15, 30, 60].map((minutes) => ({
      minutes,
      available: forecastBikes(bikeModel, s.code, s.available!, s.capacity!, now, minutes),
    })),
    profile: Array.from({ length: 24 }, (_, h) => {
      const t = hour + (h + 1) * 3600_000;
      return { at: new Date(t).toISOString(), available: profileAt(bikeModel, s.code, t) };
    }),
  });
});

app.get("/api/lines", (_, res) => {
  const rows = db.prepare("SELECT shape_id, ligne, color, path FROM lines ORDER BY ligne").all() as { path: string }[];
  res.json(rows.map((r) => ({ ...r, path: JSON.parse(r.path) })));
});

app.get("/api/stops", (_, res) => {
  res.json(db.prepare("SELECT code, nom, lat, lng FROM stops ORDER BY nom").all());
});

app.get("/api/stops/:code/passages", async (req, res) => {
  const code = req.params.code;
  if (!db.prepare("SELECT 1 FROM stops WHERE code = ?").get(code)) {
    res.status(404).json({ error: "arrêt inconnu" });
    return;
  }
  const last = db.prepare("SELECT MAX(fetched_at) AS at FROM passages WHERE stop_code = ?").get(code) as { at: string | null };
  if (last.at && last.at > minutesAgo(1)) {
    const rows = db.prepare("SELECT rank, ligne, destination, raw, eta_at FROM passages WHERE stop_code = ? AND fetched_at = ? ORDER BY rank")
      .all(code, last.at);
    res.json({ fetched_at: last.at, passages: rows });
    return;
  }
  try {
    const passages = await recordStop(code);
    res.json({ fetched_at: new Date().toISOString(), passages });
  } catch (e) {
    res.status(502).json({ error: (e as Error).message });
  }
});

type LiveBus = { pupitre: string; ligne: string; course: string; horodate: string; lat: number; lng: number; rn: number };

// Deux dernières positions (< 5 min) des bus, ou d'un seul bus.
function liveBuses(pupitre?: string) {
  return db.prepare(`
    SELECT * FROM (
      SELECT pupitre, ligne, course, horodate, lat, lng,
        ROW_NUMBER() OVER (PARTITION BY pupitre ORDER BY horodate DESC) AS rn
      FROM positions WHERE horodate > ? ${pupitre ? "AND pupitre = ?" : ""}
    ) WHERE rn <= 2 ORDER BY pupitre, rn`).all(...(pupitre ? [minutesAgo(5), pupitre] : [minutesAgo(5)])) as LiveBus[];
}

// Sens du bus : tracé de son dernier passage détecté sur cette course, sinon celui où il avance.
function locate(b: LiveBus, prev: LiveBus | null, shapes: Map<string, Shape>) {
  const last = db.prepare(
    "SELECT shape_id FROM arrivals WHERE pupitre = ? AND course = ? AND arrived_at > ? ORDER BY arrived_at DESC LIMIT 1",
  ).get(b.pupitre, b.course, minutesAgo(20)) as { shape_id: string } | undefined;
  const shape = shapes.get(last?.shape_id ?? "");
  if (shape) {
    const p = projectOnPath(shape.path, b);
    return p.offset <= 50 ? { shape, along: p.along } : null;
  }
  if (!prev) return null;
  for (const s of shapesByLine.get(b.ligne) ?? []) {
    const p0 = projectOnPath(s.path, prev), p1 = projectOnPath(s.path, b);
    if (p0.offset <= 50 && p1.offset <= 50 && p1.along > p0.along) return { shape: s, along: p1.along };
  }
  return null;
}

// Annonces Optymo (ms, par rang) pour ce bus à cet arrêt : dernière page lue, de moins de 3 min.
const optymoEtas = (stop: string, b: LiveBus) =>
  (db.prepare(`
    SELECT eta_at FROM passages
    WHERE stop_code = ? AND fetched_at = (SELECT MAX(fetched_at) FROM passages WHERE stop_code = ?) AND fetched_at > ?
      AND ligne = ? AND lower(destination) = lower(?) AND eta_at IS NOT NULL
    ORDER BY rank`).all(stop, stop, minutesAgo(3), b.ligne, b.course) as { eta_at: string }[]).map((r) => Date.parse(r.eta_at));

// Notre estimation (ms) pour l'arrêt `target`, avec l'horaire théorique de la course, jamais dans le passé (position
// vieille d'au plus 1 min). Bus à l'arrêt (même position que la précédente) : il peut attendre plus que l'horaire ne le
// dit (régulation), on cale alors son départ sur l'annonce Optymo de ce bus à son prochain arrêt.
// Au-delà de 5 min, l'estimation est mêlée à l'annonce Optymo à l'arrêt visé (`blendWithOptymo`).
function estimate(b: LiveBus, prev: LiveBus | null, shape: Shape, along: number, target: number) {
  const t = Date.parse(b.horodate);
  const trip = findTrip(timetable, shape, along, t);
  const r = predict(model, shape, along, t, target, trip);
  if (!r) return null;
  const next = Math.min(nextStopIndex(shape, along), target);
  const still = prev && prev.lat === b.lat && prev.lng === b.lng && next >= 0;
  const delay = still ? stillDelay(optymoEtas(shape.stops[next].code, b), predict(model, shape, along, t, next, trip)!.eta) : 0;
  const eta = blendWithOptymo(optymoEtas(shape.stops[target].code, b), r.eta + delay, t);
  return { eta: Math.max(eta, Date.now()), learned: r.learned, from_optymo: delay > 0 };
}

// Prochain arrêt d'un bus : notre prévision et la dernière annonce Optymo pour ce bus (ligne + destination).
app.get("/api/bus/:pupitre/next", (req, res) => {
  const [b, p] = liveBuses(req.params.pupitre);
  const prev = b && p?.course === b.course ? p : null;
  const loc = b && locate(b, prev, shapesById());
  const target = loc ? loc.shape.stops.findIndex((s) => s.along >= loc.along) : -1;
  if (!loc || target < 0) {
    res.json({ stop: null });
    return;
  }
  const stop = db.prepare("SELECT code, nom FROM stops WHERE code = ?").get(loc.shape.stops[target].code) as
    { code: string; nom: string } | undefined;
  const e = estimate(b, prev, loc.shape, loc.along, target);
  const optymo = db.prepare(`
    SELECT raw, eta_at, fetched_at FROM passages
    WHERE stop_code = ? AND fetched_at = (SELECT MAX(fetched_at) FROM passages WHERE stop_code = ?)
      AND ligne = ? AND lower(destination) = lower(?)
    ORDER BY rank LIMIT 1`).get(loc.shape.stops[target].code, loc.shape.stops[target].code, b.ligne, b.course) ?? null;
  res.json({
    stop: stop ?? { code: loc.shape.stops[target].code, nom: loc.shape.stops[target].code },
    model: e ? { eta_at: new Date(e.eta).toISOString(), from_optymo: e.from_optymo } : null,
    optymo,
  });
});

// Nos prévisions pour un arrêt, à partir des positions GPS actuelles et du modèle.
app.get("/api/stops/:code/predictions", (req, res) => {
  const code = req.params.code;
  const shapes = shapesById();
  const buses = liveBuses();

  const now = Date.now();
  const out = [];
  for (let i = 0; i < buses.length; i++) {
    const b = buses[i];
    if (b.rn !== 1) continue;
    const prev = buses[i + 1]?.pupitre === b.pupitre && buses[i + 1].course === b.course ? buses[i + 1] : null;
    const loc = locate(b, prev, shapes);
    if (!loc) continue;
    const { shape, along } = loc;
    const target = shape.stops.findIndex((s) => s.code === code && s.along >= along);
    if (target < 0) continue;
    const r = estimate(b, prev, shape, along, target);
    if (!r) continue;
    const { eta, from_optymo } = r;
    if (eta - now > 45 * 60_000) continue;
    out.push({
      pupitre: b.pupitre,
      ligne: b.ligne,
      course: b.course,
      eta_at: new Date(eta).toISOString(),
      minutes: Math.round((eta - now) / 60_000),
      learned: Math.round(r.learned * 100) / 100,
      from_optymo,
    });
  }
  res.json({ model_at: modelAt, segments: model.trainedOn, predictions: out.sort((a, b) => a.eta_at.localeCompare(b.eta_at)) });
});

// Backtest : entraîne sur les premiers 70 % de la période, évalue sur les 30 % suivants.
// shortcut: recalculé au plus toutes les 10 min, en mémoire ; à mettre en tâche de fond si ça devient lent.
let backtestCache: { key: string; at: number; result: unknown } | null = null;
app.get("/api/model/backtest", (req, res) => {
  const days = Number(req.query.days ?? 7);
  if (backtestCache?.key === String(days) && Date.now() - backtestCache.at < 10 * 60_000) {
    res.json(backtestCache.result);
    return;
  }
  const r = db.prepare("SELECT MIN(arrived_at) AS a, MAX(arrived_at) AS b FROM arrivals WHERE arrived_at > ?")
    .get(minutesAgo(days * 1440)) as { a: string | null; b: string | null };
  if (!r.a || !r.b) {
    res.json(null);
    return;
  }
  const split = new Date(Date.parse(r.a) + 0.7 * (Date.parse(r.b) - Date.parse(r.a))).toISOString();
  const result = backtest(db, shapesById(), r.a, split, r.b, timetable);
  backtestCache = { key: String(days), at: Date.now(), result };
  res.json(result);
});

// Volumes par jour (UTC) et trous de collecte (> 5 min sans relevé de positions).
app.get("/api/stats", (req, res) => {
  const days = Number(req.query.days ?? 14);
  const since = minutesAgo(days * 1440);
  const perDay = (table: string, col: string) =>
    db.prepare(`SELECT substr(${col}, 1, 10) AS day, COUNT(*) AS n FROM ${table} WHERE ${col} > ? GROUP BY day`).all(since);
  const fetches = (db.prepare("SELECT DISTINCT fetched_at AS t FROM positions WHERE fetched_at > ? ORDER BY t").all(since) as { t: string }[])
    .map((r) => Date.parse(r.t));
  const gaps = [];
  for (let i = 1; i < fetches.length; i++) {
    if (fetches[i] - fetches[i - 1] > 5 * 60_000) {
      gaps.push({ from: new Date(fetches[i - 1]).toISOString(), to: new Date(fetches[i]).toISOString() });
    }
  }
  const total = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  res.json({
    totals: { positions: total("positions"), passages: total("passages"), arrivals: total("arrivals") },
    first: fetches.length ? new Date(fetches[0]).toISOString() : null,
    last: fetches.length ? new Date(fetches.at(-1)!).toISOString() : null,
    gaps,
    perDay: {
      positions: perDay("positions", "fetched_at"),
      passages: perDay("passages", "fetched_at"),
      arrivals: perDay("arrivals", "arrived_at"),
    },
  });
});

// Erreur des estimations Optymo : arrivée réelle (détectée par GPS) - heure annoncée.
// `from`/`to` (ISO) restreignent aux annonces faites dans la fenêtre de test du backtest, pour comparer à Optymouais.
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
app.get("/api/accuracy", (req, res) => {
  const days = Number(req.query.days ?? 7);
  const [qFrom, qTo] = [req.query.from, req.query.to].map((v) => typeof v === "string" && ISO_RE.test(v) ? v : null);
  const since = qFrom ?? minutesAgo(days * 1440);
  const until = qTo && qTo < minutesAgo(30) ? qTo : minutesAgo(30);
  // Seules les annonces relatives ("approche", "N min") à 30 min max, et dont l'issue est connue
  // (heure annoncée + 30 min dépassée), sont évaluées.
  // shortcut: charge toutes les annonces de la période en mémoire ; à passer en agrégats SQL si ça devient lent.
  const rows = db.prepare(`
    SELECT stop_code, ligne, lower(destination) AS dest, fetched_at, eta_at
    FROM passages
    WHERE fetched_at > ? AND fetched_at < ? AND eta_at IS NOT NULL AND eta_at < ?
      AND (raw LIKE '%approche%' OR raw LIKE '% min%')
      AND eta_at <= strftime('%Y-%m-%dT%H:%M:%fZ', fetched_at, '+30 minutes')
    ORDER BY stop_code, fetched_at, ligne, dest, rank`)
    .all(since, until, minutesAgo(30)) as { stop_code: string; ligne: string; dest: string; fetched_at: string; eta_at: string }[];

  const arrivals = new Map<string, string[]>(); // "arrêt|ligne|destination" -> heures triées
  for (const a of db.prepare(
    `SELECT stop_code, ligne, lower(course) AS dest, arrived_at FROM arrivals WHERE arrived_at > ? ORDER BY arrived_at`,
  ).iterate(new Date(Date.parse(since) - 60_000).toISOString()) as Iterable<{ stop_code: string; ligne: string; dest: string; arrived_at: string }>) {
    const key = `${a.stop_code}|${a.ligne}|${a.dest}`;
    (arrivals.get(key) ?? arrivals.set(key, []).get(key)!).push(a.arrived_at);
  }
  const firstAtOrAfter = (list: string[], t: string) => {
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const groups = { all: new Map<string, number[]>(), bucket: new Map<string, number[]>(), hour: new Map<string, number[]>(), ligne: new Map<string, number[]>() };
  const add = (m: Map<string, number[]>, k: string, v: number) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  // Regroupe les lignes consécutives d'une même page (arrêt, relevé, ligne, destination) et les associe.
  const scored: { r: (typeof rows)[number]; actual: number }[] = [];
  for (let i = 0; i < rows.length;) {
    const r0 = rows[i];
    let j = i;
    while (j < rows.length && rows[j].stop_code === r0.stop_code && rows[j].fetched_at === r0.fetched_at &&
      rows[j].ligne === r0.ligne && rows[j].dest === r0.dest) j++;
    const group = rows.slice(i, j);
    const list = arrivals.get(`${r0.stop_code}|${r0.ligne}|${r0.dest}`) ?? [];
    const from = firstAtOrAfter(list, new Date(Date.parse(r0.fetched_at) - 60_000).toISOString());
    const matches = matchSnapshot(group.map((r) => Date.parse(r.eta_at)), list.slice(from, from + group.length + 5).map(Date.parse));
    group.forEach((r, k) => matches[k] !== null && scored.push({ r, actual: matches[k]! }));
    i = j;
  }

  let matched = 0;
  for (const { r, actual } of scored) {
    matched++;
    const errMin = (actual - Date.parse(r.eta_at)) / 60_000;
    // Délai réel, comme le backtest : Optymo et notre modèle sont classés de la même façon.
    const bucket = bucketOf(Math.round((actual - Date.parse(r.fetched_at)) / 60_000));
    const hour = parisHour(Date.parse(r.fetched_at));
    add(groups.all, "all", errMin);
    add(groups.bucket, bucket, errMin);
    add(groups.hour, hour, errMin);
    add(groups.ligne, r.ligne, errMin);
  }
  const summarize = (m: Map<string, number[]>) =>
    [...m.entries()].sort(([a], [b]) => a.localeCompare(b, "fr", { numeric: true })).map(([key, errs]) => ({ key, ...summary(errs)! }));
  res.json({
    predictions: rows.length,
    matched,
    overall: summary(groups.all.get("all") ?? []),
    byBucket: summarize(groups.bucket),
    byHour: summarize(groups.hour),
    byLigne: summarize(groups.ligne),
  });
});

// Défauts signalés par les usagers, par numéro de vélo.
const BIKE_RE = /^[\w-]{1,12}$/;
app.get("/api/bike-defects/:bike", (req, res) => {
  if (!BIKE_RE.test(req.params.bike)) return void res.status(400).json({ error: "numéro de vélo invalide" });
  res.json(listDefects(db, req.params.bike));
});
app.post("/api/bike-defects/vote/:id", (req, res) => {
  const id = Number(req.params.id);
  if (typeof req.body?.present !== "boolean") return void res.status(400).json({ error: "present attendu" });
  if (!db.prepare("SELECT 1 FROM bike_defects WHERE id = ?").get(id)) return void res.status(404).json({ error: "défaut inconnu" });
  voteDefect(db, id, req.body.present);
  res.json({ ok: true });
});
app.post("/api/bike-defects/:bike", (req, res) => {
  const label = typeof req.body?.label === "string" ? req.body.label.trim() : "";
  if (!BIKE_RE.test(req.params.bike)) return void res.status(400).json({ error: "numéro de vélo invalide" });
  if (!label || label.length > 300) return void res.status(400).json({ error: "libellé invalide" });
  res.json({ id: reportDefect(db, req.params.bike, label) });
});

app.use(express.static("web/dist"));

app.listen(8000);
console.log(`Server is running on http://localhost:8000`);
