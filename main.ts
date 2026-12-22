import express from "express";
import {
  announcementForStill,
  announcementsOf,
  blendWithOptymo,
  stillDelay,
} from "./accuracy.ts";
import { listDefects, reportDefect, voteDefect } from "./bikeDefects.ts";
import {
  type BikeMl,
  type BikeSeries,
  bikeSeries,
  emptyBikeMl,
  forecastBikesMl,
} from "./bikeMl.ts";
import {
  type BikeModel,
  forecastBikes,
  loadBikeObs,
  profileAt,
  trainBikeModel,
} from "./bikePredictor.ts";
import {
  alongAfter,
  movingOn,
  type Shape,
  startCollector,
  waitingAt,
} from "./collector.ts";
import { openDb } from "./db.ts";
import { detectDisruptions, loadExternal } from "./external.ts";
import {
  type Ctx,
  delayIndex,
  emptyMl,
  mlFactor,
  type MlModel,
  paceIndex,
  paceObs,
} from "./features.ts";
import {
  loadArrivals,
  type Model,
  nextStopIndex,
  predict,
  trainModel,
} from "./predictor.ts";
import { currentLines, matchStats } from "./roadMatch.ts";
import { findTrip, type Timetable, type Trip } from "./timetable.ts";

const db = openDb();
// Tracés de la carte recalés sur les rues à chaque lecture des tracés Optymo (chaque jour, et pour une nouvelle ligne).
const { recordStop, shapesByLine } = startCollector(
  db,
  () =>
    inWorker<number>("alignLines").then((n) =>
      n && console.log(`tracés recalés sur les rues : ${n}`)
    ).catch((e) => console.error("recalage des tracés :", e.message)),
);
const app = express();
app.use(express.json());

const minutesAgo = (m: number) =>
  new Date(Date.now() - m * 60_000).toISOString();
const shapesById = () =>
  new Map([...shapesByLine.values()].flat().map((s) => [s.shape_id, s]));

// Calculs lourds (entraînements, horaires, backtest, précision) dans worker.ts : node:sqlite est synchrone et ils
// bloquaient ici toute l'API et la collecte.
const worker = new Worker(new URL("./worker.ts", import.meta.url), {
  type: "module",
});
const pending = new Map<
  number,
  { resolve: (v: unknown) => void; reject: (e: Error) => void }
>();
let nextJob = 0;
worker.onmessage = (
  { data }: MessageEvent<{ id: number; result?: unknown; error?: string }>,
) => {
  const p = pending.get(data.id)!;
  pending.delete(data.id);
  data.error === undefined
    ? p.resolve(data.result)
    : p.reject(new Error(data.error));
};
const inWorker = <T>(kind: string, ...args: unknown[]) =>
  new Promise<T>((resolve, reject) => {
    pending.set(++nextJob, {
      resolve: resolve as (v: unknown) => void,
      reject,
    });
    worker.postMessage({ id: nextJob, kind, args });
  });

// Modèle réentraîné toutes les 10 min sur les 28 derniers jours ; vide (distance / vitesse) jusqu'au premier entraînement.
const TRAIN_DAYS = 28;
let model: Model = trainModel([], new Map());
let bikeModel: BikeModel = trainBikeModel([]);
let ml: MlModel = emptyMl();
let bikeMl: BikeMl = emptyBikeMl();
let modelAt = new Date().toISOString();
const retrain = () =>
  inWorker<{ model: Model; ml: MlModel; bikeModel: BikeModel; bikeMl: BikeMl }>(
    "train",
    TRAIN_DAYS,
  ).then((r) => {
    ({ model, ml, bikeModel, bikeMl } = r);
    modelAt = new Date().toISOString();
  }).catch((e) => console.error("entraînement :", e.message));
retrain();
setInterval(retrain, 10 * 60_000);
// Horaires théoriques (GTFS), rechargés chaque jour ; sans eux le modèle ignore seulement les attentes à l'horaire.
let timetable: Timetable | null = null;
const refreshTimetable = () =>
  inWorker<Timetable | null>("refreshTimetable").then((t) =>
    void (timetable = t ?? timetable)
  )
    .catch((e) => console.error("GTFS :", e.message));
refreshTimetable();
setInterval(refreshTimetable, 24 * 3600_000);

// Correction ML (features.ts) : servie en direct seulement si elle bat le modèle de médianes à la fois sur les 3 fenêtres
// du backtest (`validateMl`, chaque heure) et sur les arrivées réelles de la dernière heure (`trackLive`).
type MlValidation = { at: string; beats: boolean; windows: unknown[] } | null;
let mlValidation: MlValidation = null;
let bikeMlValidation: MlValidation = null;
const validate = async () => {
  await inWorker<MlValidation>("validateMl", 7).then((v) =>
    void (mlValidation = v)
  ).catch((e) => console.error("validation ML :", e.message));
  await inWorker<MlValidation>("validateBikeMl", 7).then((v) =>
    void (bikeMlValidation = v)
  )
    .catch((e) => console.error("validation ML vélos :", e.message));
};
setTimeout(validate, 5 * 60_000); // après le premier entraînement et le chargement du GTFS
setInterval(validate, 3600_000);

// Contexte des variables ML : allures des 90 dernières minutes et données externes, recalculé au plus toutes les 30 s.
let ctxCache: { at: number; ctx: Ctx } | null = null;
function liveCtx(): Ctx {
  const now = Date.now();
  if (!ctxCache || now - ctxCache.at > 30_000 || ctxCache.ctx.model !== model) {
    const arr = loadArrivals(db, minutesAgo(90), new Date(now).toISOString());
    const pace = paceIndex(paceObs(model, arr, shapesById()).map((x) => x.obs));
    ctxCache = {
      at: now,
      ctx: {
        model,
        pace,
        delays: delayIndex(arr, shapesById(), timetable),
        ext: loadExternal(db, now - 3600_000),
      },
    };
  }
  return ctxCache.ctx;
}

// Suivi en direct : toutes les 2 min, prévisions brutes (médianes et ML) des 6 prochains arrêts de chaque bus, notées
// quand le bus y passe. Erreurs absolues (min) gardées une heure.
type Pending = {
  pupitre: string;
  stop: string;
  at: number;
  model: number;
  ml: number;
};
let pendingLive: Pending[] = [];
let liveErrs: { at: number; model: number; ml: number }[] = [];
const LIVE_MIN_N = 30;
const arrivalAfter = db.prepare(
  "SELECT MIN(arrived_at) AS t FROM arrivals WHERE pupitre = ? AND stop_code = ? AND arrived_at > ? AND arrived_at < ?",
);
function trackLive() {
  const now = Date.now();
  pendingLive = pendingLive.filter((p) => {
    const r = arrivalAfter.get(
      p.pupitre,
      p.stop,
      new Date(p.at).toISOString(),
      new Date(p.at + 45 * 60_000).toISOString(),
    ) as { t: string | null };
    if (r.t) {
      const t = Date.parse(r.t);
      liveErrs.push({
        at: now,
        model: Math.abs(t - p.model) / 60_000,
        ml: Math.abs(t - p.ml) / 60_000,
      });
      return false;
    }
    return now - p.at < 50 * 60_000;
  });
  liveErrs = liveErrs.filter((e) => e.at > now - 3600_000);
  if (!ml.gbm.trees.length) return;
  const c = liveCtx();
  for (const me of seenBuses()) {
    const t = Date.parse(me.b.horodate);
    const factor = mlFactor(
      ml,
      c,
      me.shape,
      t,
      `${me.b.pupitre}|${me.b.course}`,
    );
    const next = nextStopIndex(me.shape, me.along);
    for (
      let k = next;
      k >= 0 && k < Math.min(next + 6, me.shape.stops.length);
      k++
    ) {
      const a = predict(model, me.shape, me.along, t, k, me.trip),
        b = predict(model, me.shape, me.along, t, k, me.trip, factor);
      if (a && b) {
        pendingLive.push({
          pupitre: me.b.pupitre,
          stop: me.shape.stops[k].code,
          at: t,
          model: a.eta,
          ml: b.eta,
        });
      }
    }
  }
}
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
function mlStatus() {
  const live = {
    n: liveErrs.length,
    model: mean(liveErrs.map((e) => e.model)),
    ml: mean(liveErrs.map((e) => e.ml)),
  };
  const active = !!mlValidation?.beats && ml.gbm.trees.length > 0 &&
    live.n >= LIVE_MIN_N && live.ml < live.model;
  return {
    active,
    live,
    validation: mlValidation,
    trees: ml.gbm.trees.length,
    samples: ml.samples,
    trainedAt: ml.trainedAt ? new Date(ml.trainedAt).toISOString() : null,
  };
}
// Vélos, même principe : toutes les 2 min, prévisions profils et ML à +15/+30/+60 min de chaque station, notées au
// relevé le plus proche de l'échéance (à ±3 min). Relevés des 70 dernières minutes : tendances du modèle ML.
let bikeCtxCache: {
  at: number;
  series: BikeSeries;
  ext: ReturnType<typeof loadExternal>;
} | null = null;
function bikeCtx() {
  const now = Date.now();
  if (!bikeCtxCache || now - bikeCtxCache.at > 30_000) {
    bikeCtxCache = {
      at: now,
      series: bikeSeries(loadBikeObs(db, minutesAgo(70))),
      ext: loadExternal(db, now - 3600_000),
    };
  }
  return bikeCtxCache;
}
type PendingBike = { code: string; due: number; model: number; ml: number };
let pendingBikes: PendingBike[] = [];
let bikeErrs: { at: number; model: number; ml: number }[] = [];
const bikeStatusNear = db.prepare(`
  SELECT available FROM bike_status WHERE station_code = ? AND fetched_at BETWEEN ? AND ?
  ORDER BY abs(julianday(fetched_at) - julianday(?)) LIMIT 1`);
function trackBikes() {
  const now = Date.now(), iso = (t: number) => new Date(t).toISOString();
  pendingBikes = pendingBikes.filter((p) => {
    if (p.due > now - 3 * 60_000) return true;
    const r = bikeStatusNear.get(
      p.code,
      iso(p.due - 3 * 60_000),
      iso(p.due + 3 * 60_000),
      iso(p.due),
    ) as { available: number } | undefined;
    if (r) {
      bikeErrs.push({
        at: now,
        model: Math.abs(r.available - p.model),
        ml: Math.abs(r.available - p.ml),
      });
    }
    return false;
  });
  bikeErrs = bikeErrs.filter((e) => e.at > now - 3600_000);
  if (!bikeMl.gbm.trees.length) return;
  const { series, ext } = bikeCtx();
  for (const s of db.prepare(BIKES_SQL).all() as BikeRow[]) {
    if (
      s.available === null || !s.updated_at ||
      Date.parse(s.updated_at) < now - 10 * 60_000
    ) continue;
    for (const minutes of [15, 30, 60]) {
      pendingBikes.push({
        code: s.code,
        due: now + minutes * 60_000,
        model: forecastBikes(
          bikeModel,
          s.code,
          s.available,
          s.capacity!,
          now,
          minutes,
        ),
        ml: forecastBikesMl(
          bikeMl,
          bikeModel,
          series,
          ext,
          s.code,
          s.available,
          s.capacity!,
          now,
          minutes,
        ),
      });
    }
  }
}
function bikeMlStatus() {
  const live = {
    n: bikeErrs.length,
    model: mean(bikeErrs.map((e) => e.model)),
    ml: mean(bikeErrs.map((e) => e.ml)),
  };
  const active = !!bikeMlValidation?.beats && bikeMl.gbm.trees.length > 0 &&
    live.n >= 100 && live.ml < live.model;
  return {
    active,
    live,
    validation: bikeMlValidation,
    trees: bikeMl.gbm.trees.length,
    samples: bikeMl.samples,
    trainedAt: bikeMl.trainedAt
      ? new Date(bikeMl.trainedAt).toISOString()
      : null,
  };
}

let mlActive = false, bikeMlActive = false;
setInterval(() => {
  try {
    trackLive();
    mlActive = mlStatus().active;
    trackBikes();
    bikeMlActive = bikeMlStatus().active;
    detectDisruptions(db, shapesByLine, timetable, Date.now());
  } catch (e) {
    console.error("suivi ML / perturbations :", (e as Error).message);
  }
}, 2 * 60_000);

// Dernière position de chaque bus actif + la précédente (pour le cap).
app.get("/api/bus", (_, res) => {
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY pupitre ORDER BY horodate DESC) AS rn
      FROM positions WHERE horodate > ?
    ) WHERE rn <= 2 ORDER BY pupitre, rn`).all(minutesAgo(10)) as Record<
    string,
    unknown
  >[];
  const bus = new Map<unknown, Record<string, unknown>>();
  for (const r of rows) {
    if (r.rn === 1) bus.set(r.pupitre, { ...r, prev: null });
    else if (bus.has(r.pupitre)) {
      bus.get(r.pupitre)!.prev = {
        lat: r.lat,
        lng: r.lng,
        horodate: r.horodate,
      };
    }
  }
  res.json([...bus.values()].map(({ rn: _rn, ...b }) => b));
});

// Stations e-VLS et leur dernier état connu.
const BIKES_SQL = `
  SELECT s.code, s.nom, s.lat, s.lng, b.available, b.capacity, b.updated_at
  FROM bike_stations s
  LEFT JOIN bike_status b ON b.rowid = (
    SELECT rowid FROM bike_status WHERE station_code = s.code ORDER BY fetched_at DESC LIMIT 1)`;
type BikeRow = {
  code: string;
  nom: string;
  available: number | null;
  capacity: number | null;
  updated_at: string | null;
};

app.get("/api/bikes", (_, res) => {
  res.json(db.prepare(`${BIKES_SQL} ORDER BY s.nom`).all());
});

// Prévision : état actuel, +15/+30/+60 min et profil habituel des 24 prochaines heures.
app.get("/api/bikes/:code/forecast", (req, res) => {
  const s = db.prepare(`${BIKES_SQL} WHERE s.code = ?`).get(req.params.code) as
    | BikeRow
    | undefined;
  if (!s) {
    res.status(404).json({ error: "station inconnue" });
    return;
  }
  const now = Date.now();
  const hour = now - now % 3600_000;
  res.json({
    current: s.available === null ? null : {
      available: s.available,
      capacity: s.capacity,
      updated_at: s.updated_at,
    },
    // Correction ML seulement quand le garde-fou l'a validée (bikeMlStatus).
    forecasts: s.available === null ? [] : [15, 30, 60].map((minutes) => ({
      minutes,
      available: bikeMlActive
        ? forecastBikesMl(
          bikeMl,
          bikeModel,
          bikeCtx().series,
          bikeCtx().ext,
          s.code,
          s.available!,
          s.capacity!,
          now,
          minutes,
        )
        : forecastBikes(
          bikeModel,
          s.code,
          s.available!,
          s.capacity!,
          now,
          minutes,
        ),
    })),
    ml_active: bikeMlActive,
    profile: Array.from({ length: 24 }, (_, h) => {
      const t = hour + (h + 1) * 3600_000;
      return {
        at: new Date(t).toISOString(),
        available: profileAt(bikeModel, s.code, t),
      };
    }),
  });
});

app.get("/api/lines", (_, res) => {
  res.json(
    currentLines(db, Date.now()).map((l) => ({
      shape_id: l.shape_id,
      ligne: l.ligne,
      color: l.color,
      path: JSON.parse(l.display_path ?? l.path),
    })),
  );
});

app.get("/api/stops", (_, res) => {
  res.json(
    db.prepare("SELECT code, nom, lat, lng FROM stops ORDER BY nom").all(),
  );
});

app.get("/api/stops/:code/passages", async (req, res) => {
  const code = req.params.code;
  if (!db.prepare("SELECT 1 FROM stops WHERE code = ?").get(code)) {
    res.status(404).json({ error: "arrêt inconnu" });
    return;
  }
  const last = db.prepare(
    "SELECT MAX(fetched_at) AS at FROM passages WHERE stop_code = ?",
  ).get(code) as { at: string | null };
  if (last.at && last.at > minutesAgo(1)) {
    const rows = db.prepare(
      "SELECT rank, ligne, destination, raw, eta_at FROM passages WHERE stop_code = ? AND fetched_at = ? ORDER BY rank",
    )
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

type LiveBus = {
  pupitre: string;
  ligne: string;
  course: string;
  horodate: string;
  lat: number;
  lng: number;
  rn: number;
};

// Deux dernières positions (< 5 min) des bus.
function liveBuses() {
  return db.prepare(`
    SELECT * FROM (
      SELECT pupitre, ligne, course, horodate, lat, lng,
        ROW_NUMBER() OVER (PARTITION BY pupitre ORDER BY horodate DESC) AS rn
      FROM positions WHERE horodate > ?
    ) WHERE rn <= 2 ORDER BY pupitre, rn`).all(minutesAgo(5)) as LiveBus[];
}

// Sens du bus : tracé de son dernier passage détecté sur cette course, sinon celui où il avance, sinon celui au départ
// duquel il attend, si l'horaire y prévoit une course (sans elle, 299 positions sur 346 étaient celles de bus garés).
function locate(b: LiveBus, prev: LiveBus | null, shapes: Map<string, Shape>) {
  const last = db.prepare(
    "SELECT shape_id, stop_code FROM arrivals WHERE pupitre = ? AND course = ? AND arrived_at > ? ORDER BY arrived_at DESC LIMIT 1",
  ).get(b.pupitre, b.course, minutesAgo(20)) as {
    shape_id: string;
    stop_code: string;
  } | undefined;
  const shape = shapes.get(last?.shape_id ?? "");
  if (shape) {
    const along = alongAfter(
      shape,
      b,
      shape.stops.find((s) => s.code === last!.stop_code)?.along,
    );
    return along === null ? null : { shape, along };
  }
  const onLine = shapesByLine.get(b.ligne) ?? [];
  const moving = prev && movingOn(onLine, prev, b, b.course ?? "");
  if (moving) return { shape: moving.shape, along: moving.a1 };
  const start = waitingAt(onLine, b, b.course ?? "");
  return start &&
      findTrip(timetable, start.shape, start.along, Date.parse(b.horodate))
    ? start
    : null;
}

// Bus actifs placés sur leur tracé, avec leur course théorique.
type Seen = {
  b: LiveBus;
  prev: LiveBus | null;
  shape: Shape;
  along: number;
  trip: Trip | null;
};
function seenBuses(): Seen[] {
  const shapes = shapesById();
  const buses = liveBuses();
  return buses.flatMap((b, i) => {
    if (b.rn !== 1) return [];
    const prev =
      buses[i + 1]?.pupitre === b.pupitre && buses[i + 1].course === b.course
        ? buses[i + 1]
        : null;
    const loc = locate(b, prev, shapes);
    return loc
      ? [{
        b,
        prev,
        ...loc,
        trip: findTrip(timetable, loc.shape, loc.along, Date.parse(b.horodate)),
      }]
      : [];
  });
}

// Nos estimations brutes à l'arrêt `stop` pour les autres bus de la ligne et destination de `me` (null : n'y vont pas).
const othersTo = (stop: string, me: Seen, all: Seen[]) =>
  all.filter((x) =>
    x !== me && x.b.ligne === me.b.ligne && x.b.course === me.b.course
  ).map((x) =>
    predict(
      model,
      x.shape,
      x.along,
      Date.parse(x.b.horodate),
      x.shape.stops.findIndex((s) => s.code === stop && s.along >= x.along),
      x.trip,
    )
      ?.eta ?? null
  );

// Annonces Optymo (ms, par rang) pour ce bus à cet arrêt : dernière page lue, de moins de 3 min.
const optymoEtas = (stop: string, b: LiveBus) =>
  (db.prepare(`
    SELECT eta_at FROM passages
    WHERE stop_code = ? AND fetched_at = (SELECT MAX(fetched_at) FROM passages WHERE stop_code = ?) AND fetched_at > ?
      AND ligne = ? AND lower(destination) = lower(?) AND eta_at IS NOT NULL
    ORDER BY rank`).all(stop, stop, minutesAgo(3), b.ligne, b.course) as {
    eta_at: string;
  }[]).map((r) => Date.parse(r.eta_at));

// Notre estimation (ms) pour l'arrêt `target`, avec l'horaire théorique de la course, jamais dans le passé (position
// vieille d'au plus 1 min). Bus à l'arrêt (même position que la précédente) : il peut attendre plus que l'horaire ne le
// dit (régulation), on cale alors son départ sur l'annonce Optymo de ce bus à son prochain arrêt.
// Au-delà de 5 min, l'estimation est mêlée à l'annonce Optymo à l'arrêt visé (`blendWithOptymo`).
// L'annonce d'un bus est celle que lui attribue l'alignement de la page sur tous les bus de sa ligne (`all`).
function estimate(me: Seen, all: Seen[], target: number) {
  const { b, prev, shape, along, trip } = me;
  const t = Date.parse(b.horodate);
  // Correction ML seulement quand le garde-fou l'a validée (mlStatus).
  const factor = mlActive
    ? mlFactor(ml, liveCtx(), shape, t, `${b.pupitre}|${b.course}`)
    : undefined;
  const r = predict(model, shape, along, t, target, trip, factor);
  if (!r) return null;
  const next = Math.min(nextStopIndex(shape, along), target);
  let delay = 0;
  if (prev && prev.lat === b.lat && prev.lng === b.lng && next >= 0) {
    const code = shape.stops[next].code;
    const oursNext = predict(model, shape, along, t, next, trip, factor)!.eta;
    delay = stillDelay(
      announcementForStill(
        optymoEtas(code, b),
        othersTo(code, me, all),
        oursNext,
        t,
      ),
      oursNext,
    );
  }
  const code = shape.stops[target].code;
  const own = announcementsOf(
    optymoEtas(code, b),
    [r.eta, ...othersTo(code, me, all)],
    t,
  )[0];
  const eta = blendWithOptymo(own, r.eta + delay, t);
  return {
    eta: Math.max(eta, Date.now()),
    learned: r.learned,
    from_optymo: delay > 0,
    own,
  };
}

// Prochain arrêt d'un bus : notre prévision et l'annonce Optymo de ce bus (`estimate`), s'il en a une.
app.get("/api/bus/:pupitre/next", (req, res) => {
  const all = seenBuses();
  const me = all.find((x) => x.b.pupitre === req.params.pupitre);
  const target = me ? me.shape.stops.findIndex((s) => s.along >= me.along) : -1;
  if (!me || target < 0) {
    res.json({ stop: null });
    return;
  }
  const code = me.shape.stops[target].code;
  const stop = db.prepare("SELECT code, nom FROM stops WHERE code = ?").get(
    code,
  ) as { code: string; nom: string } | undefined;
  const e = estimate(me, all, target);
  res.json({
    stop: stop ?? { code, nom: code },
    model: e
      ? { eta_at: new Date(e.eta).toISOString(), from_optymo: e.from_optymo }
      : null,
    optymo: e?.own ? { eta_at: new Date(e.own).toISOString() } : null,
  });
});

// Nos prévisions pour un arrêt, à partir des positions GPS actuelles et du modèle.
app.get("/api/stops/:code/predictions", (req, res) => {
  const code = req.params.code;
  const all = seenBuses();
  const now = Date.now();
  const out = [];
  for (const me of all) {
    const b = me.b;
    const target = me.shape.stops.findIndex((s) =>
      s.code === code && s.along >= me.along
    );
    if (target < 0) continue;
    const r = estimate(me, all, target);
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
  res.json({
    model_at: modelAt,
    segments: model.trainedOn,
    ml_active: mlActive,
    predictions: out.sort((a, b) => a.eta_at.localeCompare(b.eta_at)),
  });
});

// Backtest : entraîne sur les premiers 70 % de la période, évalue sur les 30 % suivants.
// Recalculé au plus toutes les 10 min (worker.ts), en mémoire.
const backtestCache = new Map<string, { at: number; result: unknown }>();
app.get("/api/model/backtest", async (req, res) => {
  const days = Number(req.query.days ?? 7);
  // testHours : notés sur les N dernières heures, entraînés sur les `days` jours d'avant (sinon 70 % / 30 % de la période).
  const testHours = Number(req.query.testHours ?? 0);
  const key = `${days}|${testHours}`;
  const cached = backtestCache.get(key);
  if (cached && Date.now() - cached.at < 10 * 60_000) {
    res.json(cached.result);
    return;
  }
  try {
    const result = await inWorker("runBacktest", days, testHours);
    backtestCache.set(key, { at: Date.now(), result });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// Volumes par jour (UTC) et trous de collecte (> 5 min sans relevé de positions).
app.get("/api/stats", (req, res) => {
  const days = Number(req.query.days ?? 14);
  const since = minutesAgo(days * 1440);
  const perDay = (table: string, col: string) =>
    db.prepare(
      `SELECT substr(${col}, 1, 10) AS day, COUNT(*) AS n FROM ${table} WHERE ${col} > ? GROUP BY day`,
    ).all(since);
  const fetches = (db.prepare(
    "SELECT DISTINCT fetched_at AS t FROM positions WHERE fetched_at > ? ORDER BY t",
  ).all(since) as { t: string }[])
    .map((r) => Date.parse(r.t));
  const gaps = [];
  for (let i = 1; i < fetches.length; i++) {
    if (fetches[i] - fetches[i - 1] > 5 * 60_000) {
      gaps.push({
        from: new Date(fetches[i - 1]).toISOString(),
        to: new Date(fetches[i]).toISOString(),
      });
    }
  }
  const total = (t: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  const disruptions = loadExternal(db, Date.now()).disruptions.filter((d) =>
    d.from <= Date.now() && Date.now() <= d.to
  )
    .map(({ kind, label, lignes }) => ({ kind, label, lignes }));
  res.json({
    ml: mlStatus(),
    bikeMl: bikeMlStatus(),
    disruptions,
    lines: matchStats(db, Date.now()),
    totals: {
      positions: total("positions"),
      passages: total("passages"),
      arrivals: total("arrivals"),
    },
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
app.get("/api/accuracy", async (req, res) => {
  const days = Number(req.query.days ?? 7);
  const [qFrom, qTo] = [req.query.from, req.query.to].map((v) =>
    typeof v === "string" && ISO_RE.test(v) ? v : null
  );
  const until = qTo && qTo < minutesAgo(30) ? qTo : minutesAgo(30);
  try {
    res.json(
      await inWorker("accuracy", qFrom ?? minutesAgo(days * 1440), until),
    );
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// Défauts signalés par les usagers, par numéro de vélo.
const BIKE_RE = /^[\w-]{1,12}$/;
app.get("/api/bike-defects/:bike", (req, res) => {
  if (!BIKE_RE.test(req.params.bike)) {
    return void res.status(400).json({ error: "numéro de vélo invalide" });
  }
  res.json(listDefects(db, req.params.bike));
});
app.post("/api/bike-defects/vote/:id", (req, res) => {
  const id = Number(req.params.id);
  if (typeof req.body?.present !== "boolean") {
    return void res.status(400).json({ error: "present attendu" });
  }
  if (!db.prepare("SELECT 1 FROM bike_defects WHERE id = ?").get(id)) {
    return void res.status(404).json({ error: "défaut inconnu" });
  }
  voteDefect(db, id, req.body.present);
  res.json({ ok: true });
});
app.post("/api/bike-defects/:bike", (req, res) => {
  const label = typeof req.body?.label === "string"
    ? req.body.label.trim()
    : "";
  if (!BIKE_RE.test(req.params.bike)) {
    return void res.status(400).json({ error: "numéro de vélo invalide" });
  }
  if (!label || label.length > 300) {
    return void res.status(400).json({ error: "libellé invalide" });
  }
  res.json({ id: reportDefect(db, req.params.bike, label) });
});

app.use(express.static("web/dist"));

const port = Number(Deno.env.get("OPTYMO_PORT") || 8000);
app.listen(port);
console.log(`Server is running on http://localhost:${port}`);
