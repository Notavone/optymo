import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { gzipSync } from "node:zlib";
import express from "express";
import {
  addFavorites,
  closeSession,
  deleteAccount,
  isFor,
  listFavorites,
  login,
  openSession,
  register,
  removeFavorite,
  SESSION_MS,
  tooManyTries,
  type User,
  userOf,
  validCredentials,
} from "./accounts.ts";
import { withOptymo } from "../shared/accuracy.ts";
import { confidenceAt } from "./backtest.ts";
import {
  addBikeAlert,
  checkBikeAlerts,
  listBikeAlerts,
  removeBikeAlert,
} from "./bikeAlerts.ts";
import { listDefects, reportDefect, voteDefect } from "./bikeDefects.ts";
import {
  type BikeSeries,
  bikeSeries,
  chanceOf,
  forecastBikesMl,
  type Served,
} from "./bikeMl.ts";
import {
  forecastBikes,
  loadBikeObs,
  profileAt,
  usualAt,
} from "./bikePredictor.ts";
import { alongAt, onPath, stopPosition } from "../shared/busTrack.ts";
import {
  cancelAlert,
  checkAlerts,
  followBus,
  followRun,
  listAlerts,
  type Ride,
  runKey,
  servedStops,
} from "./getOffAlerts.ts";
import {
  alongAfter,
  movingOn,
  type Shape,
  startCollector,
  waitingAt,
} from "./collector.ts";
import { openDb } from "./db.ts";
import {
  addDepart,
  createDepartWatch,
  listDeparts,
  planOf,
  removeDepart,
} from "./departAlerts.ts";
import { listPlaces, removePlace, setPlace } from "./places.ts";
import {
  createRepeatWatch,
  listRepeats,
  placeChanged,
  removeRepeat,
  saveRepeat,
} from "./repeats.ts";
import {
  detectDisruptions,
  latestApp,
  loadExternal,
  serviceState,
} from "./external.ts";
import {
  addRides,
  addVisits,
  buy,
  catchLines,
  championships,
  changeBet,
  duelOf,
  entryFor,
  gameOf,
  openDuel,
  parisDay,
  placeBet,
  reportResult,
  saveDays,
  savedDays,
  saveIndex,
  settleBets,
  settleDuels,
  wear,
  wornBy,
} from "./game.ts";
import { KINDS } from "../shared/game.ts";
import { inDepot, onDuty, withoutTwin } from "./depots.ts";
import { createLineAlerts, type LineAlert } from "./lineAlerts.ts";
import { createLive } from "./live.ts";
import {
  type Ctx,
  delayIndex,
  mlFactor,
  paceFactor,
  paceIndex,
  paceObs,
} from "./features.ts";
import { measure, type Measured, pointAt } from "../shared/geoUtils.ts";
import { isSubStop } from "../shared/types.ts";
import { loadModels, type Models } from "./models.ts";
import {
  detachDevice,
  deviceOf,
  loadVapid,
  notify,
  parseSubscription,
  removeDevice,
  saveDevice,
  startNotifications,
  type Vapid,
} from "./notifications.ts";
import {
  type ArrivalRow,
  loadArrivals,
  median,
  nextStopIndex,
  onOwnShape,
  predict,
  returnTrip,
  servedTimes,
  stillStopIndex,
  timeline,
} from "./predictor.ts";
import {
  addReport,
  alongWith,
  checkReports,
  isPlausible,
  NEAR_M,
  recentReports,
} from "./reports.ts";
import { currentLines, matchStats } from "./roadMatch.ts";
import { totalBy } from "./punctuality.ts";
import { isProblem, reportStation, stationProblems } from "./stationReports.ts";
import { changesOf, readingsOf } from "./bikeStats.ts";
import { loadPois, parsePois } from "./pois.ts";
import {
  departureOf,
  etasAhead,
  KEY_RE,
  type Live,
  tripWindow,
} from "./journeys.ts";
import type { BikeTable } from "./tripWorker.ts";
import {
  areOptions,
  isPoint,
  type TripAnswer,
  type TripQuery,
} from "../shared/trips.ts";
import {
  blockTrip,
  departures,
  findTrip,
  serviceDays,
  stopAccess,
  type Timetable,
  type Trip,
  tripOn,
} from "./timetable.ts";

const db = openDb();
// Tracés de la carte recalés sur les rues à chaque lecture des tracés Optymo (chaque jour, et pour une nouvelle ligne).
const { recordStop, lastPages, feedReads, shapesByLine, reloadShapes } =
  startCollector(
    db,
    () =>
      inWorker<number>("alignLines").then((n) =>
        n && console.log(`tracés recalés sur les rues : ${n}`)
      ).catch((e) => console.error("recalage des tracés :", e.message))
        .finally(() => {
          tracks = loadTracks();
          shared.delete("lignes");
          refreshTimetable(); // chaque nuit, et relié aux tracés du jour
        }),
    () => {
      shared.delete("carte"); // sinon calculés avant ces positions
      shared.delete("bus");
      live.push();
      live.pushPages();
      // Dès que le GPS peut juger : l'usager attend la réponse à son signalement ou à son duel.
      try {
        const now = Date.now();
        checkReports(db, shapesById(), now);
        settleDuels(db, now);
      } catch (e) {
        console.error("signalements et duels :", (e as Error).message);
      }
    },
  );
const app = express();
// Derrière Traefik (docker-compose.yml) : vraie IP des visiteurs et HTTPS, lus dans ses en-têtes. En accès direct, un
// visiteur pourrait les inventer.
if (Deno.env.get("OPTYMO_HOST")) app.set("trust proxy", 1);
app.use("/api/push", express.json({ limit: "8kb" }));
app.use(express.json());

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const minutesAgo = (m: number) =>
  new Date(Date.now() - m * 60_000).toISOString();
const shapesById = () =>
  new Map([...shapesByLine.values()].flat().map((s) => [s.shape_id, s]));

// Chaque tracé, celui d'Optymo (prévisions) et celui de la carte (`/api/lines`). En mémoire : 76 tracés à relire sinon à
// chaque appel de /api/bus.
const loadTracks = () =>
  new Map<string, { optymo: Measured; shown: Measured }>(
    (db.prepare("SELECT shape_id, path, display_path FROM lines").all() as {
      shape_id: string;
      path: string;
      display_path: string | null;
    }[]).map((l) => [l.shape_id, {
      optymo: measure(JSON.parse(l.path)),
      shown: measure(JSON.parse(l.display_path ?? l.path)),
    }]),
  );
let tracks = loadTracks();

// Calculs lourds (entraînements, horaires, backtest, précision) dans worker.ts : node:sqlite est synchrone et ils
// bloquaient ici toute l'API et la collecte.
function startWorker(file: string) {
  const worker = new Worker(new URL(file, import.meta.url), { type: "module" });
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
  return <T>(kind: string, ...args: unknown[]) =>
    new Promise<T>((resolve, reject) => {
      pending.set(++nextJob, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      worker.postMessage({ id: nextJob, kind, args });
    });
}
const inWorker = startWorker("./worker.ts");
const inTripWorker = startWorker("./tripWorker.ts");

// Volumes collectés (onglet Données) : compter des millions de lignes prend des secondes. Demandés avant l'entraînement.
type Counts = ReturnType<typeof import("./worker.ts").counts>;
let counts: Counts | null = null;
const refreshCounts = () => {
  const today = parisDay(Date.now()); // avant le calcul : un jour fini pendant qu'il tourne serait incomplet
  return inWorker<Counts>("counts", 30).then((r) => {
    counts = r;
    if (!r.punctuality.length) return; // horaires pas encore chargés
    saveDays(db, r.punctuality, today);
    settleBets(db, today);
    saveIndex(db, Date.now());
    shared.delete("championnats");
  }).catch((e) => console.error("volumes :", e.message));
};
refreshCounts();
setInterval(refreshCounts, 10 * 60_000);

// Modèles relus de data/models.bin au démarrage, puis réentraînés chaque heure sur les 28 derniers jours (worker.ts).
const TRAIN_DAYS = 28;
let { model, ml, bikeModel, bikeMl, bikeChance, at: modelAt } = loadModels();
const retrain = () =>
  inWorker<Models>("train", TRAIN_DAYS).then((r) => {
    ({ model, ml, bikeModel, bikeMl, bikeChance, at: modelAt } = r);
  }).catch((e) => console.error("entraînement :", e.message));
setInterval(retrain, 3600_000);
// Horaires théoriques (GTFS), rechargés après chaque lecture des tracés ; sans eux le modèle ignore seulement les attentes à l'horaire.
let timetable: Timetable | null = null, timetableAt = 0;
const refreshTimetable = () =>
  inWorker<Timetable | null>("refreshTimetable").then((t) => {
    if (t) [timetable, timetableAt] = [t, Date.now()];
    reloadShapes(); // le worker vient de relire les arrêts suburbains
    shared.delete("lignes");
    // Premier démarrage pendant une panne de data.gouv.fr : ni horaires ni trajets, sans attendre demain.
    if (!timetable) setTimeout(refreshTimetable, 10 * 60_000);
    prepareTrips();
  })
    .catch((e) => console.error("GTFS :", e.message));
// Trajets (tripWorker.ts) : à refaire quand les horaires, les tracés ou les rues changent.
const prepareTrips = () =>
  timetable &&
  inTripWorker("prepare", timetable)
    .catch((e) => console.error("trajets :", e.message));
// Entraînement après les horaires : sans eux, le ML n'aurait pas la variable de retard pendant toute une heure.
refreshTimetable().then(() => {
  backtestCache.clear(); // calculés sans eux
  refreshCounts(); // la ponctualité a besoin des horaires
  retrain();
});

// Correction ML (features.ts) : servie en direct seulement si elle bat le modèle de médianes à la fois sur les 3 fenêtres
// du backtest (`validateMl`, chaque heure) et sur les arrivées réelles de la dernière heure (`trackLive`).
type MlValidation = ReturnType<typeof import("./worker.ts").validateMl>;
let mlValidation: MlValidation = null;
let bikeMlValidation: ReturnType<
  typeof import("./worker.ts").validateBikeMl
> = null;
const validate = async () => {
  await inWorker<MlValidation>("validateMl", 7).then((v) =>
    void (mlValidation = v)
  ).catch((e) => console.error("validation ML :", e.message));
  await inWorker<typeof bikeMlValidation>("validateBikeMl", 7).then((v) =>
    void (bikeMlValidation = v)
  )
    .catch((e) => console.error("validation ML vélos :", e.message));
};
setTimeout(validate, 5 * 60_000); // après le premier entraînement et le chargement du GTFS
setInterval(validate, 3600_000);

// Contexte de l'allure récente et des variables ML : allures des 90 dernières minutes et données externes, recalculé au plus toutes les 30 s.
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

// Suivi en direct : toutes les 2 min, prévisions brutes (médianes à l'allure récente, et ML) des 6 prochains arrêts de chaque bus, notées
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
    const pace = paceFactor(c.pace, me.shape, t);
    const next = nextStopIndex(me.shape, me.along);
    for (
      let k = next;
      k >= 0 && k < Math.min(next + 6, me.shape.stops.length);
      k++
    ) {
      const a = predict(model, me.shape, me.along, t, k, me.trip, pace),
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
// Vélos, même principe : toutes les 2 min, état actuel, prévisions profils et ML à +15/+30/+60 min de chaque station, notées au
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
type PendingBike = { code: string; due: number } & Record<Served, number>;
let pendingBikes: PendingBike[] = [];
let bikeErrs: ({ at: number } & Record<Served, number>)[] = [];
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
        now: Math.abs(r.available - p.now),
        model: Math.abs(r.available - p.model),
        ml: Math.abs(r.available - p.ml),
      });
    }
    return false;
  });
  bikeErrs = bikeErrs.filter((e) => e.at > now - 3600_000);
  const { series, ext } = bikeCtx();
  for (const s of db.prepare(BIKES_SQL).all() as BikeRow[]) {
    if (s.available === null) continue;
    for (const minutes of [15, 30, 60]) {
      pendingBikes.push({
        code: s.code,
        due: now + minutes * 60_000,
        now: s.available,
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
    now: mean(bikeErrs.map((e) => e.now)),
    model: mean(bikeErrs.map((e) => e.model)),
    ml: mean(bikeErrs.map((e) => e.ml)),
  };
  // Servi seulement si la validation et la dernière heure le trouvent plus juste que l'état actuel (et, pour le ML, que les profils).
  const best = bikeMlValidation?.serve ?? "now";
  const served: Served = best !== "now" && live.n >= 100 &&
      live[best] < live.now &&
      (best === "model" ||
        bikeMl.gbm.trees.length > 0 && live.ml < live.model)
    ? best
    : "now";
  return {
    active: served === "ml",
    served,
    live,
    validation: bikeMlValidation,
    trees: bikeMl.gbm.trees.length,
    samples: bikeMl.samples,
    trainedAt: bikeMl.trainedAt
      ? new Date(bikeMl.trainedAt).toISOString()
      : null,
  };
}

const alertLines = createLineAlerts(db, shapesByLine);
let lineAlerts: LineAlert[] | null = null; // pas encore cherchées
let service: ReturnType<typeof serviceState> | null = null; // pas encore cherché
let mlActive = false, bikeServed: Served = "now";
setInterval(() => {
  try {
    trackLive();
    mlActive = mlStatus().active;
    trackBikes();
    bikeServed = bikeMlStatus().served;
    const now = Date.now();
    service = serviceState(shapesByLine, timetable, feedReads, now);
    lineAlerts = alertLines(
      detectDisruptions(db, shapesByLine, timetable, feedReads, now),
      now,
    );
  } catch (e) {
    console.error("suivi ML / perturbations :", (e as Error).message);
  }
}, 2 * 60_000);

// Périodes proposées par l'onglet Données : chaque autre valeur lancerait son propre backtest.
app.use("/api", (req, res, next) => {
  const { days, testHours } = req.query;
  if (
    (days !== undefined && !["1", "7", "14", "30"].includes(String(days))) ||
    (testHours !== undefined && !["0", "24"].includes(String(testHours)))
  ) return void res.status(400).json({ error: "période invalide" });
  next();
});

// Dernière position de chaque bus actif + la précédente (pour le cap), et sa position estimée (`estimatedPosition`) si on sait
// le situer sur un tracé (position de moins de 5 min).
// `parked` : dans un dépôt (depots.ts) et pas sur sa ligne, qui peut le longer ; le site le masque, sauf réglage contraire.
// Hors service ailleurs qu'au dépôt, un bus n'est pas envoyé du tout : il peut être garé chez son chauffeur.
app.get("/api/bus", (_, res) => {
  res.json(share("carte", LIVE_MS, busesOnMap));
});
function busesOnMap() {
  const duty = busesOnDuty();
  const rows = liveBuses(10).filter((b) => duty.has(b.pupitre) || inDepot(b));
  const recent = minutesAgo(5);
  const estimated = new Map(
    seenBuses(rows.filter((b) => b.horodate > recent))
      .map((me) => [me.b.pupitre, estimatedPosition(me)]),
  );
  return rows.flatMap(({ rn, ...b }, i) => {
    if (rn !== 1) return [];
    const p = rows[i + 1];
    const prev = p?.pupitre === b.pupitre
      ? { lat: p.lat, lng: p.lng, horodate: p.horodate }
      : null;
    const at = estimated.get(b.pupitre) ?? null;
    return [{ ...b, prev, estimated: at, parked: !at && inDepot(b) }];
  });
}

// Stations e-VLS et leur dernier relevé de moins de 10 min (null sinon : un vieux compte passerait pour l'état actuel).
const BIKES_SQL = `
  SELECT s.code, s.nom, s.lat, s.lng, b.available, b.capacity, b.updated_at
  FROM bike_stations s
  LEFT JOIN bike_status b ON b.rowid = (
    SELECT rowid FROM bike_status WHERE station_code = s.code
      AND fetched_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 minutes')
    ORDER BY fetched_at DESC LIMIT 1)`;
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

/**
 * Vélos prévus à une station dont on a le dernier relevé. Les modèles ne sont validés que jusqu'à une heure ; au-delà, l'état
 * actuel : de 1 à 12 h, il se trompe moins que les profils (10 jours de décembre 2026).
 */
const bikesIn = (s: BikeRow, now: number, minutes: number) =>
  bikeServed === "now" || minutes > 60
    ? s.available!
    : bikeServed === "ml"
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
    );

/** Dernier relevé avec un vélo, ou le plus ancien des 30 derniers jours si la station n'en a jamais eu depuis. */
const emptySince = (code: string) => {
  const from = minutesAgo(30 * 1440);
  const read = (where: string, order: string) =>
    (db.prepare(
      `SELECT fetched_at AS at FROM bike_status WHERE station_code = ? AND fetched_at >= ? ${where} ORDER BY fetched_at ${order} LIMIT 1`,
    ).get(code, from) as { at: string } | undefined)?.at;
  return read("AND available > 0", "DESC") ?? read("", "ASC") ?? null;
};

// Prévision : état actuel, +15/+30/+60 min, relevés des dernières 24 h et profil habituel des 24 prochaines heures.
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
    // Un modèle seulement quand le garde-fou l'a validé (bikeMlStatus), sinon l'état actuel.
    forecasts: s.available === null ? [] : [15, 30, 60].map((minutes) => ({
      minutes,
      available: bikesIn(s, now, minutes),
    })),
    ml_active: bikeServed === "ml",
    served: bikeServed,
    // Chances qu'il reste un vélo dans une heure, de 1 à 3 vélos ; null si la table n'a pas fait ses preuves.
    chance: s.available !== null && bikeMlValidation?.chance
      ? chanceOf(bikeChance, s.code, s.available)
      : null,
    empty_since: s.available === 0 ? emptySince(s.code) : null,
    over: !!counts?.over.includes(s.code),
    problems: stationProblems(db, s.code, now),
    history: db.prepare(
      "SELECT fetched_at AS at, available FROM bike_status WHERE station_code = ? AND fetched_at >= ? ORDER BY fetched_at",
    ).all(s.code, minutesAgo(24 * 60)),
    profile: Array.from({ length: 24 }, (_, h) => {
      const t = hour + (h + 1) * 3600_000;
      return {
        at: new Date(t).toISOString(),
        available: usualAt(bikeModel, s.code, t),
      };
    }),
  });
});

// Les 7 derniers jours d'une station : changements seulement. Hors du flux (LIVE_RE), le site la relit de temps en temps.
app.get("/api/bikes/:code/history", (req, res) => {
  const { code } = req.params;
  if (!db.prepare("SELECT 1 FROM bike_stations WHERE code = ?").get(code)) {
    return void res.status(404).json({ error: "station inconnue" });
  }
  res.json(changesOf(readingsOf(db, code, minutesAgo(7 * 1440))));
});

// Compressée et gardée jusqu'à la prochaine lecture des tracés ou des horaires : 0,3 s et 2 Mo sinon, à chaque visiteur. Une
// heure au plus, car `currentLines` écarte les lignes sans réponse depuis 7 jours.
const linesJson = () => {
  const shapes = shapesById();
  const names = new Map(
    (db.prepare("SELECT code, nom FROM stops").all() as {
      code: string;
      nom: string;
    }[]).map((s) => [s.code, s.nom]),
  );
  return gzipSync(JSON.stringify(
    currentLines(db, Date.now()).map((l) => {
      const path = JSON.parse(l.display_path ?? l.path);
      const stops = shapes.get(l.shape_id)?.stops ?? [];
      const shown = onPath(
        stops.map(({ along }) => ({ along, at: 0 })),
        measure(JSON.parse(l.path)),
        measure(path),
      );
      return {
        shape_id: l.shape_id,
        ligne: l.ligne,
        color: l.color,
        path,
        complete: isUrban(shapes.get(l.shape_id)) ||
          !!shapes.get(l.shape_id)?.complete, // tous ses arrêts sont connus
        vers: shapes.get(l.shape_id)?.ends[1] ?? "",
        // Dans l'ordre de passage. `along` : distance (m) le long de `path`, comme `estimated.points` de /api/bus.
        stops: stops.map(({ code }, i) => ({
          code,
          nom: names.get(code) ?? code,
          along: shown[i].along,
        })),
      };
    }),
  ));
};
app.get("/api/lines", (_, res) => {
  res.set({ "Content-Type": "application/json", "Content-Encoding": "gzip" })
    .send(share("lignes", 3600_000, linesJson));
});

// `accessible` : en fauteuil, d'après l'horaire officiel ; null si inconnu, absent tant que l'horaire n'est pas chargé.
app.get("/api/stops", (_, res) => {
  const access = timetable && stopAccess(timetable);
  const stops = db.prepare("SELECT code, nom, lat, lng FROM stops ORDER BY nom")
    .all() as { code: string }[];
  res.json(
    access
      ? stops.map((s) => ({ ...s, accessible: access.get(s.code) ?? null }))
      : stops,
  );
});

// Lieux d'OpenStreetMap (commerces, écoles…), cherchés dans le navigateur (shared/pois.ts) : la frappe ne vient pas ici.
let pois: Uint8Array | null = null; // JSON compressé : 750 Ko sinon
const refreshPois = () =>
  loadPois((text) => {
    const stops = db.prepare("SELECT lat, lng FROM stops").all() as {
      lat: number;
      lng: number;
    }[];
    pois = gzipSync(JSON.stringify(parsePois(text, stops)));
  })
    .catch((e) => console.error("lieux :", e.message));
refreshPois();
setInterval(refreshPois, 24 * 3600_000);
app.get("/api/pois", (_, res) => {
  if (!pois) return void res.status(503).json({ error: "lieux en chargement" });
  res.set({
    "Content-Type": "application/json",
    "Content-Encoding": "gzip",
    "Cache-Control": "max-age=86400",
  }).send(pois);
});

// Dernière version publiée des applications, qui se comparent à elle (AppUpdate.tsx). Lue ici une fois par heure pour tous : GitHub
// n'accepte que 60 demandes par heure et par adresse, et un opérateur mobile en partage une entre beaucoup de téléphones.
let appVersion: number | null = null;
const refreshApp = () =>
  latestApp().then(
    (n) => appVersion = n,
    (e) => console.error("version des applications :", e.message),
  );
refreshApp();
setInterval(refreshApp, 3600_000);
app.get("/api/app", (_, res) => {
  res.json({ latest: appVersion });
});

// Départs prévus des 7 jours qui viennent (`stops=code,code…`), que le site garde pour ses arrêts favoris (src/lib/offline.ts).
// Redemandés à chaque ouverture, mais renvoyés seulement si le jour ou l'horaire a changé (ETag). Un code inconnu vaut null.
const MAX_CODES = 20; // comme dans src/lib/offline.ts
app.get("/api/timetable", (req, res) => {
  const codes = String(req.query.stops ?? "").split(",");
  if (codes.length > MAX_CODES || codes.some((c) => !c || c.length > 60)) {
    return void res.status(400).json({ error: "arrêts invalides" });
  }
  if (!timetable) {
    return void res.status(503).json({ error: "horaires en chargement" });
  }
  const now = Date.now();
  const today = Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO("Europe/Paris").toPlainDate();
  res.set({ ETag: `"${timetableAt}-${today}"`, "Cache-Control": "no-cache" });
  if (req.fresh) return void res.status(304).end();
  res.json(departures(timetable, codes, now));
});

app.get("/api/stops/:code/passages", async (req, res) => {
  const code = req.params.code;
  if (!db.prepare("SELECT 1 FROM stops WHERE code = ?").get(code)) {
    res.status(404).json({ error: "arrêt inconnu" });
    return;
  }
  if (isSubStop(code)) {
    return void res.json({ fetched_at: null, passages: [] });
  }
  const last = lastPages.get(code);
  try {
    res.json(
      last && last.fetched_at > minutesAgo(1) ? last : await recordStop(code),
    );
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

// Calculs sur les bus en direct, partagés par tous les visiteurs pendant `ms` : placer les bus sur leurs tracés prend 40 ms, et
// chaque carte ouverte le redemandait. Vidés par un signalement, visible aussitôt.
const LIVE_MS = 5000; // les positions changent toutes les 30 s
const shared = new Map<string, { until: number; value: unknown }>();
function share<T>(key: string, ms: number, compute: () => T): T {
  const now = Date.now(), known = shared.get(key);
  if (known && now < known.until) return known.value as T;
  const value = compute();
  shared.set(key, { until: now + ms, value });
  return value;
}

// Bus en service (`onDuty`) : une heure de positions à relire.
const busesOnDuty = () =>
  share("service", 10_000, () => {
    const now = Date.now();
    return new Set(
      busTrails(60)
        .filter((t) => onDuty(shapesByLine.get(t[0].ligne) ?? [], t, now))
        .map((t) => t[0].pupitre),
    );
  });

// Positions de chaque bus, de moins de `minutes` min, la plus récente d'abord. INDEXED BY : sans lui, SQLite relit tout l'historique
// pour trier par bus. 1 min de marge : une position peut être datée un peu après sa collecte.
function busTrails(minutes: number) {
  const rows = db.prepare(`
    SELECT * FROM positions INDEXED BY positions_fetched
    WHERE fetched_at > ? AND horodate > ? ORDER BY pupitre, horodate DESC`)
    .all(minutesAgo(minutes + 1), minutesAgo(minutes)) as LiveBus[];
  return [...Map.groupBy(rows, (b) => b.pupitre).values()].map(withoutTwin)
    .filter((t) => t.length);
}

// Les deux dernières positions de chaque bus.
const liveBuses = (minutes = 5) =>
  busTrails(minutes).flatMap((trail) =>
    trail.slice(0, 2).map((b, i): LiveBus => ({ ...b, rn: i + 1 }))
  );

// Sens du bus : tracé de son dernier passage détecté sur cette course, sinon celui où il avance, sinon celui au départ
// duquel il attend, si l'horaire y prévoit une course (sans elle, 299 positions sur 346 étaient celles de bus garés).
function locate(
  b: LiveBus,
  prev: LiveBus | null,
  shapes: Map<string, Shape>,
  last?: ArrivalRow,
) {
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

// Passages de la dernière heure, par bus.
const recentPasses = () =>
  Map.groupBy(
    loadArrivals(db, minutesAgo(60), new Date().toISOString()),
    (a) => a.pupitre,
  );
// Dernier passage du bus sur sa course en cours : plus ancien, il peut dater d'un trajet précédent, dans l'autre sens.
const lastPass = (b: LiveBus, passes: ReturnType<typeof recentPasses>) =>
  passes.get(b.pupitre)?.findLast((p) =>
    p.course === b.course && p.t > Date.now() - 20 * 60_000
  );
const runOf = (b: LiveBus, passes: ReturnType<typeof recentPasses>) =>
  blockTrip(
    timetable,
    passes.get(b.pupitre) ?? [],
    b.course,
    Date.parse(b.horodate),
  );

// Bus actifs placés sur leur tracé, avec leur course théorique : `run` d'après leurs passages (`blockTrip`, null si rien ne la
// dit), qui donne la variante et la course suivante, et `trip`, la même ou à défaut celle de leur position (`tripOn`).
// Un signalement plus récent que le dernier relevé GPS (reports.ts) corrige `along` et devient l'heure du relevé (`horodate`).
type Seen = {
  b: LiveBus;
  prev: LiveBus | null;
  shape: Shape;
  along: number;
  gps: number; // `along` au dernier relevé GPS, sans les signalements
  trip: Trip | null;
  run: Trip | null;
};
function seenBuses(buses = liveBuses(), passes = recentPasses()): Seen[] {
  const shapes = shapesById();
  const reports = recentReports(db, minutesAgo(5));
  return buses.flatMap((b, i) => {
    if (b.rn !== 1) return [];
    const prev =
      buses[i + 1]?.pupitre === b.pupitre && buses[i + 1].course === b.course
        ? buses[i + 1]
        : null;
    const last = lastPass(b, passes);
    const found = locate(b, prev, shapes, last);
    const run = found && runOf(b, passes);
    const loc = found &&
      onOwnShape(timetable, found, run, shapes, b, last?.stop_code);
    if (!loc) return [];
    const t = Date.parse(b.horodate);
    const trip = tripOn(timetable, run, loc.shape, loc.along, t);
    const me = { b, prev, ...loc, gps: loc.along, run, trip };
    const report = reports.findLast((r) =>
      r.pupitre === b.pupitre && r.course === b.course && r.at > b.horodate
    );
    const along = report ? alongWith(model, me, t, isStill(me), report) : null;
    if (!report || along === null) return [me];
    // Vu à l'arrêt : le bus n'est plus là où il attendait (`isStill`).
    return [{
      ...me,
      along,
      b: { ...b, horodate: report.at },
      prev: report.present ? null : prev,
    }];
  });
}

// Les bus en direct : leurs passages, leur place (`seenBuses`) et leur course suivante. Ensemble : gardées à part, un bus qui
// change de course entre les deux calculs serait annoncé deux fois.
const liveNow = () =>
  share("bus", LIVE_MS, () => {
    const buses = liveBuses(), passes = recentPasses();
    const all = seenBuses(buses, passes);
    return { passes, all, next: nextTrips(buses, passes, all) };
  });

// Course suivante de chaque bus (`returnTrip`), avec sa place (null : non situé).
function nextTrips(
  buses: LiveBus[],
  passes: Map<string, ArrivalRow[]>,
  all: Seen[],
) {
  const shapes = shapesById();
  return buses.flatMap((b) => {
    if (b.rn !== 1) return [];
    const me = all.find((x) => x.b.pupitre === b.pupitre) ?? null;
    const next = returnTrip(
      model,
      shapes,
      {
        course: b.course,
        t: Date.parse((me?.b ?? b).horodate),
        served: lastPass(b, passes)?.stop_code,
      },
      me ? me.run : runOf(b, passes),
      me,
    );
    return next ? [{ b, me, next }] : [];
  });
}

// Même position que la précédente : le bus attend.
const isStill = ({ b, prev }: Pick<Seen, "b" | "prev">) =>
  prev !== null && prev.lat === b.lat && prev.lng === b.lng;

// Allure récente des segments, ou correction ML quand le garde-fou l'a validée (mlStatus).
const activeFactor = ({ b, shape }: Seen) =>
  mlActive
    ? mlFactor(
      ml,
      liveCtx(),
      shape,
      Date.parse(b.horodate),
      `${b.pupitre}|${b.course}`,
    )
    : paceFactor(liveCtx().pace, shape, Date.parse(b.horodate));

// Où le bus devrait être à `now`, en m le long du tracé d'Optymo.
const placeNow = (me: Seen, now: number) =>
  isStill(me) ? me.along : alongAt(
    timeline(
      model,
      me.shape,
      me.along,
      Date.parse(me.b.horodate),
      me.trip,
      activeFactor(me),
    ),
    now,
  );

// Position estimée maintenant sur le tracé de la carte, et trajet des 2 min qui suivent la position GPS (`points`) : le site y
// avance le bus en continu entre deux appels. Un bus à l'arrêt y reste : sur 8 h de relevés, le faire repartir donnait
// 150 m d'erreur médiane au relevé suivant, contre 23 m sans bouger.
function estimatedPosition(me: Seen) {
  const { b, shape, along, trip } = me;
  const track = tracks.get(shape.shape_id);
  if (!track) return null;
  const t = Date.parse(b.horodate);
  const points = onPath(
    isStill(me)
      ? [{ along, at: t }]
      : timeline(model, shape, along, t, trip, activeFactor(me)),
    track.optymo,
    track.shown,
  );
  const { lat, lng } = pointAt(track.shown, alongAt(points, Date.now()));
  return { lat, lng, shape_id: shape.shape_id, points };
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
const optymoEtas = (stop: string, b: LiveBus) => {
  const page = lastPages.get(stop);
  if (!page || page.fetched_at <= minutesAgo(3)) return [];
  return page.passages.filter((p) =>
    p.eta_at && p.ligne === b.ligne &&
    p.destination.toLowerCase() === b.course?.toLowerCase()
  ).map((p) => Date.parse(p.eta_at!));
};

// Notre estimation (ms) pour l'arrêt `target`, avec l'horaire théorique de la course, jamais dans le passé (position
// vieille d'au plus 1 min). Bus à l'arrêt (même position que la précédente) : il peut attendre plus que l'horaire ne le
// dit (régulation), on cale alors son départ sur l'annonce Optymo de ce bus à son prochain arrêt.
// Au-delà de 5 min, l'estimation est mêlée à l'annonce Optymo à l'arrêt visé (`blendWithOptymo`).
// L'annonce d'un bus est celle que lui attribue l'alignement de la page sur tous les bus de sa ligne (`all`).
function estimate(me: Seen, all: Seen[], target: number) {
  const { b, shape, along, trip } = me;
  const t = Date.parse(b.horodate);
  const factor = activeFactor(me);
  const r = predict(model, shape, along, t, target, trip, factor);
  if (!r) return null;
  const next = stillStopIndex(shape, along, target);
  const at = (i: number) => {
    const code = shape.stops[i].code;
    return { etas: optymoEtas(code, b), others: othersTo(code, me, all) };
  };
  const still = isStill(me) && next >= 0;
  const { eta, own, delay } = withOptymo(
    r.eta,
    t,
    at(target),
    still
      ? {
        ours: predict(model, shape, along, t, next, trip, factor)!.eta,
        ...at(next),
      }
      : null,
  );
  return {
    eta: Math.max(eta, Date.now()),
    learned: r.learned,
    from_optymo: delay > 0,
    own,
  };
}

// Score de confiance d'une prévision (`confidenceAt`), d'après la dernière fenêtre notée de `validateMl` (vide
// après un trou de collecte). null si rien ne le mesure :
// tracés suburbains, absents du backtest, et serveur tout juste démarré.
const confidence = (eta: number, shape: Shape) =>
  shape.shape_id.startsWith("SN") ? null : confidenceAt(
    mlValidation?.windows.findLast((w) => w.byForecast.length)?.byForecast ??
      [],
    mlActive ? "ml" : "model",
    eta - Date.now(),
  );

// `ahead` : les arrêts devant un bus (`rank` : rang sur son tracé), avec notre prévision et l'annonce Optymo de ce bus
// (`estimate`), s'il en a une. Tous, et pas le prochain seul : le site passe au suivant sans attendre. `place` : son tracé,
// sa position parmi les arrêts (`stopPosition`) et son heure à chaque arrêt (`times` : passage détecté, sinon prévision, null
// si inconnue), et `from`, le rang du premier arrêt où un usager peut encore le signaler (-1 : aucun) ; null si on ne sait pas le situer. Pas d'heure au premier arrêt : on n'y détecte que l'arrivée du bus au
// terminus, pas son départ. Ailleurs, jamais avant l'arrêt précédent : l'annonce Optymo mêlée à chaque prévision les
// croisait parfois (31 s au plus).
app.get("/api/bus/:pupitre/next", (req, res) => {
  const { passes, all } = liveNow();
  // Bus hors service : inconnu ici aussi, comme pour `/api/bus`.
  const me = busesOnDuty().has(req.params.pupitre)
    ? all.find((x) => x.b.pupitre === req.params.pupitre)
    : undefined;
  const target = me ? me.shape.stops.findIndex((s) => s.along >= me.along) : -1;
  const etas = me?.shape.stops.map((_, i) =>
    target >= 0 && i >= target ? estimate(me, all, i) : null
  ) ?? [];
  const served = me &&
    servedTimes(
      me.shape,
      me.along,
      me.b.course,
      passes.get(me.b.pupitre) ?? [],
    );
  let last = 0;
  const place = me && me.shape.stops.length
    ? {
      shape_id: me.shape.shape_id,
      pos: stopPosition(me.shape, me.along),
      from: me.shape.stops.findIndex((s) =>
        s.along >= me.gps - NEAR_M
      ),
      times: me.shape.stops.map(({ code }, i) => {
        const t = i && (served!.get(code) ?? etas[i]?.eta);
        return t ? new Date(last = Math.max(last, t)).toISOString() : null;
      }),
    }
    : null;
  const stopName = db.prepare("SELECT nom FROM stops WHERE code = ?");
  const ahead = target < 0 ? [] : me!.shape.stops.slice(target).map(
    ({ code }, k) => {
      const e = etas[target + k];
      const stop = stopName.get(code) as { nom: string } | undefined;
      return {
        rank: target + k,
        stop: { code, nom: stop?.nom ?? code },
        model: e
          ? {
            eta_at: new Date(e.eta).toISOString(),
            from_optymo: e.from_optymo,
            confidence: confidence(e.eta, me!.shape),
          }
          : null,
        optymo: e?.own ? { eta_at: new Date(e.own).toISOString() } : null,
      };
    },
  );
  res.json({ place, ahead });
});

// Nos prévisions pour un arrêt, à partir des positions GPS actuelles et du modèle : chaque bus sur son trajet en cours, puis
// sur le suivant (`returnTrip`), sans attendre qu'il ait fait demi-tour. `after` : destination qu'il doit d'abord atteindre.
app.get("/api/stops/:code/predictions", (req, res) => {
  const code = req.params.code;
  const { all, next } = liveNow();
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
      shape_id: me.shape.shape_id,
      eta_at: new Date(eta).toISOString(),
      minutes: Math.round((eta - now) / 60_000),
      learned: Math.round(r.learned * 100) / 100,
      from_optymo,
      confidence: confidence(eta, me.shape),
      after: null as string | null,
    });
  }
  for (const { b, me, next: r } of next) {
    const target = r.shape.stops.findIndex((s) => s.code === code);
    const p = predict(model, r.shape, 0, r.from, target, r.trip);
    if (!p || p.eta - now > 45 * 60_000) continue;
    const eta = Math.max(p.eta, now);
    out.push({
      pupitre: b.pupitre,
      ligne: r.shape.ligne,
      course: r.trip.gtfs.course,
      shape_id: r.shape.shape_id,
      eta_at: new Date(eta).toISOString(),
      minutes: Math.round((eta - now) / 60_000),
      learned: Math.round(p.learned * 100) / 100,
      from_optymo: false,
      confidence: null, // trajet suivant : pas dans le backtest
      after: me && b.course,
    });
  }
  res.json({
    model_at: modelAt,
    segments: model.trainedOn,
    ml_active: mlActive,
    predictions: out.sort((a, b) => a.eta_at.localeCompare(b.eta_at)),
  });
});

// Courses suivies en direct, pour les trajets : nos prévisions aux arrêts devant chaque bus sur sa course en cours, puis à ceux
// de la suivante, comme ci-dessus.
const tripOf = (me: Seen) =>
  [me.run, me.trip].find((x) => x?.gtfs.shape_id === me.shape.shape_id);
const liveTrips = () => share("courses", 15_000, findLiveTrips);
function findLiveTrips(): Live[] {
  const now = Date.now(), { all, next } = liveNow();
  const trips = new Map<string, Live>();
  const add = (trip: Trip, pupitre: string, etas: [string, number][]) => {
    const key = `${trip.gtfs.id}|${trip.midnight}`;
    if (etas.length && !trips.has(key)) {
      trips.set(key, {
        id: trip.gtfs.id,
        midnight: trip.midnight,
        pupitre,
        etas,
      });
    }
  };
  // Course sûre (`run`) d'abord : deux bus proches peuvent avoir la même d'après leur position.
  for (const me of all.toSorted((a, b) => Number(!a.run) - Number(!b.run))) {
    const trip = tripOf(me);
    if (!trip) continue;
    add(
      trip,
      me.b.pupitre,
      etasAhead(
        trip,
        trip === me.run,
        me,
        now,
        (k) => estimate(me, all, k)?.eta,
      ),
    );
  }
  for (const { b, next: r } of next) {
    add(
      r.trip,
      b.pupitre,
      r.shape.stops.flatMap(({ code }, k): [string, number][] => {
        const p = predict(model, r.shape, 0, r.from, k, r.trip);
        return p ? [[code, Math.max(p.eta, now)]] : [];
      }),
    );
  }
  return [...trips.values()];
}

// Vélos prévus à chaque station de `from` à `until`, tous les quarts d'heure : `bikesIn` jusqu'à 12 h, puis nombre habituel à
// cette heure (à 3 h, il se trompe de 3 vélos, contre 1,1 à 1,5 pour l'état actuel ; à 12 h, à peu près autant). Station sans
// relevé récent : inconnu jusqu'à 3 h (supposé), puis habituel.
const BIKE_STEP_MS = 15 * 60_000;
const BIKE_NOW_MS = 12 * 3600_000, BIKE_UNKNOWN_MS = 3 * 3600_000;
function bikeTable(from: number, until: number): BikeTable {
  const now = Date.now();
  const start = Math.max(from, now);
  const n = Math.max(1, Math.ceil((until - start) / BIKE_STEP_MS) + 1);
  return {
    from: start,
    step: BIKE_STEP_MS,
    nowFrom: bikeServed === "now" ? now : now + 3600_000,
    stations: new Map(
      (db.prepare(BIKES_SQL).all() as BikeRow[]).map((s) => {
        const usualFrom = now +
          (s.available === null ? BIKE_UNKNOWN_MS : BIKE_NOW_MS);
        return [s.code, {
          capacity: s.capacity,
          over: !!counts?.over.includes(s.code),
          usualFrom,
          counts: Array.from({ length: n }, (_, i) => {
            const t = start + i * BIKE_STEP_MS;
            return t >= usualFrom
              ? profileAt(bikeModel, s.code, t)
              : s.available === null
              ? null
              : bikesIn(s, now, (t - now) / 60_000);
          }),
        }];
      }),
    ),
  };
}

// Trajets (shared/trips.ts). En POST : les positions n'entrent pas dans les journaux d'accès. Rien n'est enregistré.
const searchTrips = (q: TripQuery, now: number) =>
  inTripWorker<TripAnswer | null>(
    "trips",
    q,
    liveTrips(),
    bikeTable(...tripWindow(Date.parse(q.at), q.arriveBy)),
    now,
  );
const MAX_SEARCHES = 20; // en attente dans le worker : au-delà, mieux vaut refuser que faire patienter
const DISRUPTED_MS = 3 * 3600_000; // une perturbation en cours concerne encore les départs des 3 h qui viennent
const MAX_SEARCHES_IP = 8; // un seul visiteur ne doit pas prendre toutes les places ; changer vite d'options en laisse plusieurs en cours
const searches: (string | undefined)[] = []; // adresse IP de chaque recherche en cours
app.post("/api/trips", async (req, res) => {
  const { from, to, at, keep, ...rest } = req.body ?? {};
  const options = { wheelchair: false, ...rest };
  if (!isPoint(from) || !isPoint(to)) {
    return void res.status(400).json({ error: "point hors de la zone" });
  }
  if (
    typeof at !== "string" || !ISO_RE.test(at) || isNaN(Date.parse(at)) ||
    !areOptions(options)
  ) return void res.status(400).json({ error: "recherche invalide" });
  const { ip } = req;
  if (
    searches.length >= MAX_SEARCHES ||
    searches.filter((x) => x === ip).length >= MAX_SEARCHES_IP
  ) {
    return void res.status(429).json({ error: "trop de recherches en cours" });
  }
  searches.push(ip);
  try {
    const now = Date.now();
    const { arriveBy, modes, maxTransfers, wheelchair } = options;
    const q: TripQuery = {
      from,
      to,
      at,
      arriveBy,
      modes,
      maxTransfers,
      wheelchair,
      // Un lien abîmé se contente de la recherche.
      keep: typeof keep?.id === "string" && typeof keep.key === "string" &&
          KEY_RE.test(keep.key)
        ? { id: keep.id, key: keep.key }
        : undefined,
    };
    const answer = await searchTrips(q, now);
    if (!answer) {
      return void res.status(503).json({ error: "horaires en chargement" });
    }
    const active = loadExternal(db, now).disruptions.filter((d) =>
      d.from <= now && now <= d.to
    );
    const { all } = liveNow();
    for (const trip of answer.trips) {
      for (const leg of trip.legs) {
        if (leg.kind !== "bus" || !leg.pupitre) continue;
        // Seulement sur sa course en cours : la suivante n'est pas dans le backtest.
        const me = all.find((x) =>
          x.b.pupitre === leg.pupitre && tripOf(x)?.gtfs.id === leg.run.id
        );
        leg.confidence = me
          ? confidence(Date.parse(leg.start), me.shape)
          : null;
      }
      if (
        Date.parse(trip.start) > now + DISRUPTED_MS ||
        Date.parse(trip.end) < now
      ) continue;
      const lignes = new Set(
        trip.legs.flatMap((l) => l.kind === "bus" ? l.ligne : []),
      );
      trip.disruptions = active.flatMap(({ label, lignes: hit }) =>
        hit.filter((ligne) => lignes.has(ligne)).map((ligne) => ({
          ligne,
          label,
        }))
      );
    }
    res.json(answer);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  } finally {
    searches.splice(searches.indexOf(ip), 1);
  }
});

// Un usager à l'arrêt voit le bus attendu, ou ne le voit pas (reports.ts). Seulement le premier bus de sa ligne et
// destination, prévu bientôt : 5 min s'il est là (il peut être en avance), 1 min s'il manque, plus 1 min de marge pour
// l'âge de la page affichée. Ou l'usager suit ce bus, depuis son panneau ou un trajet, et dit à quel arrêt il est
// (`isPlausible`) ; pas pour un bus hors service : accepter dirait où il est garé.
app.post("/api/stops/:code/reports", (req, res) => {
  const code = req.params.code;
  const { pupitre, present } = req.body ?? {};
  if (typeof pupitre !== "string" || typeof present !== "boolean") {
    return void res.status(400).json({ error: "pupitre et present attendus" });
  }
  if (tooManyTries(`signalement|${req.ip}`)) {
    return void res.status(429).json({ error: "trop de signalements" });
  }
  const passes = recentPasses(), now = Date.now();
  const all = seenBuses(liveBuses(), passes);
  const me = all.find((x) => x.b.pupitre === pupitre);
  const target = me
    ? me.shape.stops.findIndex((s) => s.code === code && s.along >= me.along)
    : -1;
  const eta = me && estimate(me, all, target)?.eta;
  const raw = me &&
    predict(
      model,
      me.shape,
      me.along,
      Date.parse(me.b.horodate),
      target,
      me.trip,
    )?.eta;
  const expected = me && eta && raw &&
    eta - now <= (present ? 6 : 2) * 60_000 &&
    !othersTo(code, me, all).some((o) => o !== null && o < raw - 60_000);
  if (
    !me ||
    !(expected || present && busesOnDuty().has(pupitre) &&
        isPlausible(me.shape, code, me.gps, placeNow(me, now)))
  ) {
    return void res.status(409).json({ error: "bus non attendu à cet arrêt" });
  }
  // Tracé des derniers passages du bus : sur une autre variante, le passage signalé couperait les segments appris et
  // ferait doublon avec celui du GPS (`arrivals_once`).
  const { ligne, course } = me.b;
  const last = lastPass(me.b, passes);
  const seen = shapesById().get(last?.shape_id ?? "");
  const rank = (c?: string) => seen?.stops.findIndex((s) => s.code === c) ?? -1;
  const shape = seen && rank(code) >= rank(last?.stop_code) ? seen : me.shape;
  const report = addReport(
    db,
    {
      stop_code: code,
      pupitre,
      ligne,
      course,
      shape_id: shape.shape_id,
      present,
    },
    userOf(db, tokenOf(req))?.id ?? null,
    now,
    // Au premier arrêt, le bus attend souvent son départ : cette attente serait apprise comme temps de trajet.
    shape.stops[0]?.code !== code,
  );
  shared.clear();
  // Signaleur de confiance : montré à tous tout de suite, les autres au prochain relevé GPS.
  if (report?.weight === 1) live.push();
  res.json({ ok: true, id: report?.id ?? null });
});
// Ce que le GPS en a dit, avec ou sans compte (`reportResult`). Rien d'autre : l'id se devine, et le reste dirait qui était où.
app.get("/api/reports/:id", (req, res) => {
  const userId = userOf(db, tokenOf(req))?.id ?? null;
  const result = reportResult(db, Number(req.params.id), userId);
  if (result) return void res.set("Cache-Control", "no-store").json(result);
  res.status(404).json({ error: "signalement inconnu" });
});

// Backtest : entraîne sur les premiers 70 % de la période, évalue sur les 30 % suivants, avec l'erreur d'Optymo sur les mêmes
// jours (`optymo`). Gardé une heure : chaque calcul occupe environ une minute le worker, qui fait aussi les entraînements.
type Backtest = ReturnType<typeof import("./worker.ts").runBacktest>;
const backtestCache = new Map<
  string,
  { at: number; result: Promise<Backtest>; done?: Backtest }
>();
app.get("/api/model/backtest", async (req, res) => {
  const days = Number(req.query.days ?? 7);
  // testHours : notés sur les N dernières heures, entraînés sur les `days` jours d'avant (sinon 70 % / 30 % de la période).
  const testHours = Number(req.query.testHours ?? 0);
  const key = `${days}|${testHours}`;
  // Le calcul en cours est gardé aussi : deux visiteurs ne le lancent pas deux fois.
  let cached = backtestCache.get(key);
  if (!cached || Date.now() - cached.at > 3600_000) {
    cached = {
      at: Date.now(),
      result: inWorker("runBacktest", days, testHours),
    };
    backtestCache.set(key, cached);
  }
  try {
    cached.done = await cached.result;
    // Pas encore de passages : à refaire à la prochaine demande.
    if (!cached.done && backtestCache.get(key) === cached) {
      backtestCache.delete(key);
    }
    res.json(cached.done);
  } catch (e) {
    if (backtestCache.get(key) === cached) backtestCache.delete(key);
    res.status(500).json({ error: (e as Error).message });
  }
});

// Volumes collectés, ponctualité et stations vides ou pleines sur `days` jours, état des modèles et perturbations.
app.get("/api/stats", (req, res) => {
  if (!counts) {
    return void res.status(503).json({ error: "volumes en cours de calcul" });
  }
  const since = minutesAgo(Number(req.query.days ?? 14) * 1440);
  const { totals, gaps, perDay } = counts;
  const recent = <T extends { day: string }>(rows: T[]) =>
    rows.filter((r) => r.day >= since.slice(0, 10));
  const passes = recent(counts.punctuality), bikes = recent(counts.bikes);
  const uses = recent(counts.bikeUse.uses);
  const spells = Map.groupBy(recent(counts.bikeUse.spells), (s) => s.nom);
  const { last } = db.prepare("SELECT MAX(fetched_at) AS last FROM positions")
    .get() as { last: string | null };
  const disruptions = loadExternal(db, Date.now()).disruptions.filter((d) =>
    d.from <= Date.now() && Date.now() <= d.to
  )
    .map(({ kind, label, lignes }) => ({ kind, label, lignes }));
  res.json({
    ml: mlStatus(),
    bikeMl: bikeMlStatus(),
    disruptions,
    lines: matchStats(db, Date.now()),
    totals,
    last,
    gaps: gaps.filter((g) => g.to > since),
    perDay: {
      positions: recent(perDay.positions),
      passages: recent(perDay.passages),
      arrivals: recent(perDay.arrivals),
    },
    punctuality: {
      byLigne: totalBy(passes, "ligne", ["early", "ok", "late"]),
      byHour: totalBy(passes, "hour", ["early", "ok", "late"]),
    },
    bikes: totalBy(bikes, "nom", ["n", "empty", "full"]).map((s) => {
      const days = bikes.filter((b) => b.nom === s.key);
      return {
        ...s,
        max: Math.max(...days.map((d) => d.max)),
        capacity: days.at(-1)!.capacity,
        // Combien de fois elle s'est vidée, et pour combien de temps (médiane, en minutes).
        spells: spells.get(s.key)?.length ?? 0,
        spell: median(spells.get(s.key)?.map((x) => x.minutes) ?? []),
      };
    }),
    bikesTaken: {
      byHour: totalBy(uses, "hour", ["n"]),
      byStation: totalBy(uses, "nom", ["n"]),
    },
  });
});

// L'erreur d'Optymo sur la période de test d'un backtest, demandée à part par l'ancienne version du site, qu'un appareil garde
// jusqu'à sa prochaine ouverture. Rien n'est calculé ici : une période libre chargeait toute la base en mémoire.
app.get("/api/accuracy", (req, res) => {
  const { from, to } = req.query;
  for (const { done } of backtestCache.values()) {
    if (done && done.split === from && done.to === to) {
      return void res.json(done.optymo);
    }
  }
  res.status(404).json({ error: "période inconnue" });
});

// Problème signalé à une station de vélos (stationReports.ts).
app.post("/api/bikes/:code/reports", (req, res) => {
  const { code } = req.params, { kind, voter } = req.body ?? {};
  if (
    !isProblem(kind) || typeof voter !== "string" || !VOTER_RE.test(voter) ||
    !db.prepare("SELECT 1 FROM bike_stations WHERE code = ?").get(code)
  ) return void res.status(400).json({ error: "signalement invalide" });
  if (tooManyTries(`station|${req.ip}`)) {
    return void res.status(429).json({ error: "trop de signalements" });
  }
  reportStation(db, code, kind, voter, Date.now());
  res.json({ ok: true });
});

const VOTER_RE = /^[0-9a-f-]{36}$/;
// Défauts signalés par les usagers, par numéro de vélo.
const BIKE_RE = /^[\w-]{1,12}$/;
app.get("/api/bike-defects/:bike", (req, res) => {
  if (!BIKE_RE.test(req.params.bike)) {
    return void res.status(400).json({ error: "numéro de vélo invalide" });
  }
  res.json(listDefects(db, req.params.bike));
});
/** Champs facultatifs d'un vote ; null s'ils sont mal formés. */
const voteExtra = (body: { voter?: unknown; note?: unknown } | undefined) => {
  const { voter, note } = body ?? {};
  if (
    voter !== undefined &&
    !(typeof voter === "string" && VOTER_RE.test(voter))
  ) return null;
  if (note !== undefined && !(typeof note === "string" && note.length <= 200)) {
    return null;
  }
  return { voter, note: note?.trim() };
};
app.post("/api/bike-defects/vote/:id", (req, res) => {
  const id = Number(req.params.id);
  const extra = voteExtra(req.body);
  if (typeof req.body?.present !== "boolean" || !extra) {
    return void res.status(400).json({ error: "vote invalide" });
  }
  if (!db.prepare("SELECT 1 FROM bike_defects WHERE id = ?").get(id)) {
    return void res.status(404).json({ error: "défaut inconnu" });
  }
  if (tooManyTries(`defaut|${req.ip}`)) {
    return void res.status(429).json({ error: "trop de signalements" });
  }
  voteDefect(db, id, req.body.present, extra);
  res.json({ ok: true });
});
app.post("/api/bike-defects/:bike", (req, res) => {
  const label = typeof req.body?.label === "string"
    ? req.body.label.trim()
    : "";
  if (!BIKE_RE.test(req.params.bike)) {
    return void res.status(400).json({ error: "numéro de vélo invalide" });
  }
  const extra = voteExtra(req.body);
  if (!label || label.length > 300 || !extra) {
    return void res.status(400).json({ error: "signalement invalide" });
  }
  if (tooManyTries(`defaut|${req.ip}`)) {
    return void res.status(429).json({ error: "trop de signalements" });
  }
  res.json({ id: reportDefect(db, req.params.bike, label, extra) });
});

// Comptes : session dans un cookie illisible par le JS de la page. SameSite=Lax et corps JSON écartent les requêtes forgées
// depuis un autre site.
const COOKIE = "optymo_session";
const tokenOf = (req: express.Request) =>
  req.headers.cookie?.match(/(?:^|;\s*)optymo_session=([0-9a-f]{64})/)?.[1] ??
    "";
const accountOf = (u: User) => ({
  username: u.username,
  favorites: listFavorites(db, u.id),
  places: listPlaces(db, u.id),
  repeats: listRepeats(db, u.id),
  bus: wornBy(db, u.id).bus ?? null, // forme achetée, dessinée par la carte sans demander le jeu
});
// Inscription et connexion ; les favoris déjà choisis dans le navigateur (`favorites`) s'ajoutent à ceux du compte.
const signIn = (
  open: typeof login,
  failure: { status: number; error: string },
) =>
async (req: express.Request, res: express.Response) => {
  const { username, password, favorites } = req.body ?? {};
  if (!validCredentials(username, password)) {
    return void res.status(400).json({
      error: "pseudo ou mot de passe invalide",
    });
  }
  if (tooManyTries(req.ip ?? "")) {
    return void res.status(429).json({ error: "trop d'essais" });
  }
  const user = await open(db, username, password);
  // La session avant toute écriture : elle vérifie que le compte existe encore.
  const token = user && openSession(db, user);
  if (!token) {
    return void res.status(failure.status).json({ error: failure.error });
  }
  addFavorites(db, user.id, favorites);
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: req.secure,
    maxAge: SESSION_MS,
  });
  res.json(accountOf(user));
};
app.post(
  "/api/auth/register",
  signIn(register, { status: 409, error: "pseudo déjà pris" }),
);
app.post(
  "/api/auth/login",
  signIn(login, { status: 401, error: "pseudo ou mot de passe faux" }),
);
app.post("/api/auth/logout", (req, res) => {
  closeSession(db, tokenOf(req));
  detachDevice(db, req.body);
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});
app.get("/api/auth/me", (req, res) => {
  const user = userOf(db, tokenOf(req));
  // Sinon le navigateur garderait une copie des lieux privés après la déconnexion.
  res.set("Cache-Control", "no-store").json(user && accountOf(user));
});
// Compte où écrire, ou réponse 401 ou 409 (`isFor`).
const ownerOf = (
  req: express.Request,
  res: express.Response,
  orMissing = false,
) => {
  const user = userOf(db, tokenOf(req));
  if (user && isFor(user, req.body, orMissing)) return user;
  if (user) res.status(409).json({ error: "autre compte connecté" });
  else res.status(401).json({ error: "non connecté" });
  return null;
};
// Suppression du compte, mot de passe à l'appui : la session seule peut être celle d'un appareil prêté. 403 et non 401, que le
// site prend pour une session finie. Le calcul du mot de passe d'abord : rien ne change plus ensuite.
app.delete("/api/auth/me", async (req, res) => {
  const { username, password } = req.body ?? {};
  if (!validCredentials(username, password)) {
    return void res.status(400).json({ error: "mot de passe invalide" });
  }
  if (tooManyTries(req.ip ?? "")) {
    return void res.status(429).json({ error: "trop d'essais" });
  }
  const proven = await login(db, username, password);
  const user = ownerOf(req, res);
  if (!user) return;
  if (proven?.id !== user.id) {
    return void res.status(403).json({ error: "mot de passe faux" });
  }
  deleteAccount(db, user.id);
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});
// Sans `username` : page ouverte avant qu'il soit envoyé.
app.post("/api/favorites", (req, res) => {
  const user = ownerOf(req, res, true);
  if (!user) return;
  addFavorites(db, user.id, req.body);
  res.json(listFavorites(db, user.id));
});
app.delete("/api/favorites/:kind/:code", (req, res) => {
  const user = ownerOf(req, res, true);
  if (!user) return;
  removeFavorite(db, user.id, req.params.kind, req.params.code);
  res.json(listFavorites(db, user.id));
});
// Maison et Travail : le lieu est dans le corps, jamais dans l'adresse.
app.post("/api/places", (req, res) => {
  const user = ownerOf(req, res);
  if (!user) return;
  if (!setPlace(db, user.id, req.body)) {
    return void res.status(400).json({ error: "lieu invalide ou hors zone" });
  }
  placeChanged(db, user.id, req.body.kind);
  res.json(listPlaces(db, user.id));
});
app.delete("/api/places/:kind", (req, res) => {
  const user = ownerOf(req, res);
  if (!user) return;
  removePlace(db, user.id, req.params.kind);
  placeChanged(db, user.id, req.params.kind);
  res.json(listPlaces(db, user.id));
});
// Trajets réguliers (repeats.ts), lus avec le compte. `id` : celui à modifier ou à supprimer, sinon un nouveau.
app.post("/api/repeats", (req, res) => {
  const user = ownerOf(req, res);
  if (!user) return;
  const error = saveRepeat(db, user.id, req.body);
  if (error) return void res.status(error).json({ error: "trajet refusé" });
  res.json(listRepeats(db, user.id));
});
app.delete("/api/repeats", (req, res) => {
  const user = ownerOf(req, res);
  if (!user) return;
  removeRepeat(db, user.id, req.body.id);
  res.json(listRepeats(db, user.id));
});

// Le jeu (game.ts) : points, fiabilité, paris, duels et lignes du compte. Privé ; null sans compte.
app.get("/api/game", (req, res) => {
  const user = userOf(db, tokenOf(req));
  res.set("Cache-Control", "no-store")
    .json(user && gameOf(db, user.id, Date.now()));
});
// Les championnats, les mêmes pour tous : ni pseudo ni pari d'un compte. `counts` a le jour en cours, recalculé toutes les 10 min.
// Gardés jusqu'au prochain changement de prix : un prix périmé serait refusé à l'inscription.
const allChampionships = () => {
  const now = Date.now(), today = parisDay(now);
  const due = KINDS.map((k) => entryFor(db, k, now))
    .map((e) => Date.parse(e.rises ?? e.closes) - now);
  return share("championnats", Math.min(60_000, ...due), () => {
    const saved = savedDays(db).filter((r) => r.day !== today);
    const live = counts!.punctuality.filter((r) => r.day === today);
    return championships(db, [...saved, ...live], now);
  });
};
app.get("/api/championships", (_, res) => {
  if (counts) return void res.json(allChampionships());
  res.status(503).json({ error: "classements en cours de calcul" });
});
// Refus d'une règle du jeu : 422, car le site lit 409 comme un changement de compte.
for (
  const [path, act] of [
    ["/api/bets", placeBet],
    ["/api/bets/change", changeBet],
  ] as const
) {
  app.post(path, (req, res) => {
    const user = ownerOf(req, res);
    if (!user) return;
    if (!counts) {
      return void res.status(503).json({
        error: "classements pas encore prêts",
      });
    }
    const { lines } = allChampionships();
    const error = act(db, user.id, req.body, lines, Date.now());
    if (error) return void res.status(422).json({ error });
    shared.delete("championnats");
    res.json(gameOf(db, user.id, Date.now()));
  });
}
// Boutique : acheter un article, porter ou retirer un article acheté.
for (
  const [path, act] of [
    ["/api/shop", buy],
    ["/api/shop/wear", wear],
  ] as const
) {
  app.post(path, (req, res) => {
    const user = ownerOf(req, res);
    if (!user) return;
    const error = act(db, user.id, req.body, Date.now());
    if (error) return void res.status(422).json({ error });
    res.json(gameOf(db, user.id, Date.now()));
  });
}
// Duel sur le bus `pupitre` à l'arrêt `stop`. Nos deux prévisions se calculent ici : le site pourrait en envoyer d'autres.
// Pas au dernier arrêt : le bus y change de destination, et seules 35 % de ses arrivées sont vues (2 % à Valdoie Mairie).
app.post("/api/duels", (req, res) => {
  const user = ownerOf(req, res);
  if (!user) return;
  const { pupitre, stop, minutes, stake } = req.body;
  const { all } = liveNow();
  const me = busesOnDuty().has(pupitre)
    ? all.find((x) => x.b.pupitre === pupitre)
    : undefined;
  const target = me
    ? me.shape.stops.findIndex((s) => s.code === stop && s.along >= me.along)
    : -1;
  const e = target > 0 && target < me!.shape.stops.length - 1
    ? estimate(me!, all, target)
    : null;
  if (!e?.own) {
    return void res.status(422).json({ error: "bus non attendu à cet arrêt" });
  }
  const { ligne, course } = me!.b, now = Date.now();
  const bus = { pupitre, ligne, course, stop_code: stop };
  const duel = openDuel(
    db,
    user.id,
    bus,
    minutes,
    e.eta,
    e.own,
    now,
    stake,
  );
  if (typeof duel === "string") {
    return void res.status(422).json({ error: duel });
  }
  res.json({ id: duel });
});
app.get("/api/duels/:id", (req, res) => {
  const user = userOf(db, tokenOf(req));
  const duel = user && duelOf(db, Number(req.params.id), user.id);
  if (duel) return void res.set("Cache-Control", "no-store").json(duel);
  res.status(404).json({ error: "duel inconnu" });
});
// Fin d'un trajet suivi : ses voyages confirmés par l'appareil, sans date, ni lieu, ni trajet.
app.post("/api/rides", (req, res) => {
  const user = ownerOf(req, res);
  if (!user) return;
  addRides(db, user.id, req.body.trips);
  res.json({ ok: true });
});
// Lignes et stations trouvées sur place : l'appareil envoie leur nom, jamais sa position.
app.post("/api/visits", (req, res) => {
  const user = ownerOf(req, res);
  if (!user) return;
  addVisits(db, user.id, req.body.places);
  res.json({ ok: true });
});
// Version précédente du site : les numéros des lignes prises.
app.post("/api/caught-lines", (req, res) => {
  const user = ownerOf(req, res);
  if (!user) return;
  catchLines(db, user.id, req.body.lignes);
  res.json({ ok: true });
});

// Perturbations confirmées en cours (lineAlerts.ts), celles dont les lignes favorites sont alertées.
app.get("/api/line-alerts", (_, res) => {
  if (lineAlerts) return void res.json(lineAlerts);
  res.status(503).json({ error: "perturbations pas encore cherchées" });
});

// État des réseaux urbain et suburbain : en marche, arrêté (la nuit) ou en panne de positions (external.ts).
app.get("/api/service", (_, res) => {
  if (service) return void res.json(service);
  res.status(503).json({ error: "état du service pas encore cherché" });
});

// Données en direct (live.ts). Le serveur s'appelle lui-même : ce qu'une route refuse ou cache l'est aussi dans le flux.
const live = createLive(async (path) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    signal: AbortSignal.timeout(30_000),
  });
  return { status: r.status, text: await r.text() };
});
app.get("/api/live", (req, res) => live.open(req.query.u, res, req.ip));

// Notifications (notifications.ts), avec ou sans compte. Une route qui en a besoin retrouve l'appareil avec `deviceOf(db, req.body)`.
let vapid: Vapid | null = null;
try {
  vapid = loadVapid();
  startNotifications(db, vapid, Deno.env.get("OPTYMO_HOST"));
} catch (e) {
  console.error("notifications désactivées :", (e as Error).message);
}
app.use("/api/push", (_, res, next) => {
  if (vapid) return next();
  res.status(503).json({ error: "notifications indisponibles" });
});
app.get("/api/push/key", (_, res) => {
  res.json({ key: vapid!.publicKey });
});
// Rappelée à chaque ouverture du site : rattache l'appareil au compte connecté, ou l'en détache. Accepté : après
// l'expiration d'une session, les alertes du compte continuent tant que le site n'est pas rouvert sur l'appareil.
app.post("/api/push/subscribe", (req, res) => {
  const subscription = parseSubscription(req.body);
  if (!subscription) {
    return void res.status(400).json({ error: "abonnement invalide" });
  }
  if (!deviceOf(db, subscription) && tooManyTries(`appareil|${req.ip}`)) {
    return void res.status(429).json({ error: "trop d'appareils" });
  }
  const userId = userOf(db, tokenOf(req))?.id ?? null;
  saveDevice(db, vapid!.publicKey, subscription, userId, req.body.previous);
  res.json({ ok: true });
});
app.post("/api/push/unsubscribe", (req, res) => {
  removeDevice(db, req.body);
  res.json({ ok: true });
});
app.post("/api/push/test", (req, res) => {
  const device = deviceOf(db, req.body);
  if (!device) return void res.status(404).json({ error: "appareil inconnu" });
  if (tooManyTries(`essai|${device.id}`) || tooManyTries(`essai|${req.ip}`)) {
    return void res.status(429).json({ error: "trop d'essais" });
  }
  const now = Date.now();
  notify(db, { device: device.id }, {
    key: `essai|${now}`,
    title: "Notification d'essai",
    body: "Les notifications fonctionnent sur cet appareil.",
    url: "#/compte",
    tag: "essai",
    expiresAt: now + 5 * 60_000,
    urgency: "high",
  });
  res.json({ ok: true });
});

// Alertes de départ d'un trajet (departAlerts.ts), avec ou sans compte. En POST, même pour les lire : l'adresse de l'appareil est
// secrète. Chaque route rend les alertes actives de l'appareil.
const departRoute =
  (change: (device: number, req: express.Request) => number | void) =>
  (req: express.Request, res: express.Response) => {
    const device = deviceOf(db, req.body);
    const error = device ? change(device.id, req) : 404;
    if (error) {
      return void res.status(error).json({ error: "alerte impossible" });
    }
    res.json(listDeparts(db, device!.id, timetable));
  };
app.post("/api/depart-alerts/list", departRoute(() => {}));
app.post(
  "/api/depart-alerts",
  departRoute((device, req) => {
    if (!vapid || !timetable) return 503;
    const now = Date.now(), plan = planOf(timetable, req.body, now, db);
    if (!plan) return 400;
    if (Date.parse(plan.start) <= now) return 409; // déjà parti
    if (!addDepart(db, device, plan, now, timetable, req.body.seen)) return 429;
    checkDeparts(); // tant que nos prévisions sont celles que montrait le site
  }),
);
app.delete(
  "/api/depart-alerts",
  departRoute((device, req) => removeDepart(db, device, req.body.id)),
);
// Alertes d'une station de vélos (bikeAlerts.ts), sur le même modèle.
const bikeAlertRoute =
  (change: (device: number, req: express.Request) => number | void) =>
  (req: express.Request, res: express.Response) => {
    const device = deviceOf(db, req.body);
    const error = device ? change(device.id, req) : 404;
    if (error) {
      return void res.status(error).json({ error: "alerte impossible" });
    }
    res.json(listBikeAlerts(db, device!.id, Date.now()));
  };
app.post("/api/bike-alerts/list", bikeAlertRoute(() => {}));
app.post(
  "/api/bike-alerts",
  bikeAlertRoute((device, req) =>
    vapid ? addBikeAlert(db, device, req.body, Date.now()) : 503
  ),
);
app.delete(
  "/api/bike-alerts",
  bikeAlertRoute((device, req) => removeBikeAlert(db, device, req.body.id)),
);
const watchDeparts = createDepartWatch(db);
function checkDeparts() {
  try {
    watchDeparts(timetable, liveTrips, feedReads);
  } catch (e) {
    console.error("alertes de départ :", (e as Error).message);
  }
}
// Trajets réguliers : une recherche à la fois, puis une pause, pour que celles des usagers passent entre deux.
const watchRepeats = createRepeatWatch(db, () => timetable, async (q, now) => {
  const answer = await searchTrips(q, now);
  await new Promise((done) => setTimeout(done, 250));
  return answer;
});
setInterval(() => {
  checkDeparts();
  try {
    checkBikeAlerts(db);
  } catch (e) {
    console.error("alertes vélos :", (e as Error).message);
  }
  if (vapid) watchRepeats();
}, 15_000);
// Alertes de descente (getOffAlerts.ts), liées à l'appareil. Lignes urbaines seulement : les suburbaines passent deux fois à
// certains arrêts, et leurs alertes n'ont pas été rejouées.
const isUrban = (shape?: Shape) => shape?.shape_id.startsWith("UN") ?? false;
/**
 * Un bus sur son tracé, avec nos prévisions brutes : mêlées aux annonces d'Optymo, elles pourraient sonner trop tard. Encore au
 * terminus, il en part à l'heure de sa course.
 */
function rideOf(me: Seen): Ride {
  const { b, shape, along } = me, at = Date.parse(b.horodate);
  const trip = tripOf(me), factor = activeFactor(me);
  const leaves = trip ? departureOf(trip, me, at) : 0;
  const from = leaves ? shape.stops[0].along : along;
  const etas = new Map<number, number | null>(); // plusieurs alertes pour un même bus
  const eta = (rank: number) => {
    if (shape.stops[rank]?.along < along) return null;
    if (!etas.has(rank)) {
      const p = predict(
        model,
        shape,
        from,
        leaves || at,
        rank,
        me.trip,
        factor,
      );
      etas.set(rank, p?.eta ?? null);
    }
    return etas.get(rank)!;
  };
  return {
    pupitre: b.pupitre,
    course: b.course,
    run: trip ? runKey(trip.gtfs.id, trip.midnight) : null,
    sure: !!trip && trip === me.run,
    shape,
    along,
    at,
    eta,
    leaves,
  };
}
const liveRides = () => {
  const buses = liveBuses(), passes = recentPasses();
  let runs: Map<string, string> | undefined;
  return {
    ride: (pupitre: string) => {
      const [me] = seenBuses(
        buses.filter((b) => b.pupitre === pupitre),
        passes,
      );
      return me && rideOf(me);
    },
    busOf: (run: string) =>
      (runs ??= new Map(
        liveTrips().map((l) => [runKey(l.id, l.midnight), l.pupitre]),
      )).get(run),
  };
};
const startedAt = Date.now();
/** Une seule transaction : 300 alertes mises à jour une à une bloquaient le serveur 500 ms. */
function runAlerts() {
  db.exec("BEGIN IMMEDIATE");
  try {
    checkAlerts(db, liveRides, startedAt);
  } finally {
    try {
      db.exec("COMMIT"); // même après une erreur : ce qui est fait reste juste
    } catch (e) {
      db.exec("ROLLBACK"); // laissée ouverte, elle bloquerait toutes les suivantes
      // deno-lint-ignore no-unsafe-finally -- voulu : sans COMMIT, cette erreur passe avant celle du contrôle
      throw e;
    }
  }
}
if (vapid) {
  setInterval(() => {
    try {
      runAlerts();
    } catch (e) {
      console.error("alertes de descente :", (e as Error).message);
    }
  }, 5000);
}
/** Arrêts desservis par une course sur notre tracé, null si l'horaire manque. */
const servedOf = (
  shape: Shape,
  trip = timetable?.trips.get(shape.shape_id)?.[0],
) => timetable && trip ? servedStops(db, timetable, trip, shape) : null;
/** Course du GTFS demandée par le site, null si elle n'existe pas ce jour-là. */
function runAsked(run: unknown) {
  const { id, midnight, on, off } = (run ?? {}) as Record<string, unknown>;
  if (
    !timetable || typeof id !== "string" || !Number.isInteger(midnight) ||
    !Number.isInteger(on) || !Number.isInteger(off) ||
    Math.abs(midnight as number - Date.now()) > 30 * 86_400_000
  ) return null;
  const trip = [...timetable.trips.values()].flat().find((t) => t.id === id);
  const runs = serviceDays(timetable, midnight as number + 12 * 3600_000)
    .some((d) =>
      d.midnight === midnight && trip && d.services.has(trip.service)
    );
  return trip && runs
    ? {
      trip,
      midnight: midnight as number,
      on: on as number,
      off: off as number,
    }
    : null;
}
app.post("/api/push/descente/liste", (req, res) => {
  const device = deviceOf(db, req.body);
  res.json(device ? listAlerts(db, device.id, liveRides) : []);
});
app.post("/api/push/descente/annuler", (req, res) => {
  const device = deviceOf(db, req.body);
  if (!device) return void res.status(404).json({ error: "appareil inconnu" });
  if (!Number.isInteger(req.body.id)) {
    return void res.status(400).json({ error: "id attendu" });
  }
  cancelAlert(db, device.id, req.body.id);
  res.json(listAlerts(db, device.id, liveRides));
});
// `{ pupitre, stop }` depuis un bus, `{ run }` depuis un trajet (`BusLeg.run`).
app.post("/api/push/descente", (req, res) => {
  const device = deviceOf(db, req.body);
  if (!device) return void res.status(404).json({ error: "appareil inconnu" });
  const { pupitre, stop, run } = req.body;
  let refusal: ReturnType<typeof followBus>;
  if (run !== undefined) {
    const asked = runAsked(run);
    if (!asked) return void res.status(400).json({ error: "course inconnue" });
    const shape = shapesById().get(asked.trip.shape_id);
    refusal = shape && isUrban(shape)
      ? followRun(db, device.id, asked, shape, servedOf(shape, asked.trip)!)
      : "stop";
  } else {
    if (typeof pupitre !== "string" || typeof stop !== "string") {
      return void res.status(400).json({ error: "bus et arrêt attendus" });
    }
    const [me] = seenBuses(liveBuses().filter((b) => b.pupitre === pupitre));
    refusal = me && isUrban(me.shape)
      ? followBus(
        db,
        device.id,
        rideOf(me),
        stop,
        servedOf(me.shape, tripOf(me)?.gtfs),
      )
      : "stop";
  }
  if (refusal) {
    return void res.status(refusal === "limit" ? 429 : 409).json({
      error: refusal === "limit" ? "trop d'alertes" : "arrêt ou bus non suivi",
    });
  }
  runAlerts(); // déjà entre les deux derniers arrêts : tout de suite
  res.json(listAlerts(db, device.id, liveRides));
});

// Autorité locale à installer sur l'iPhone (scripts/certificat.ps1). Seul fichier de data/ servi : la clé du serveur est à côté.
app.get("/certificat.crt", (_req, res) => {
  if (!existsSync("data/certificat.crt")) return void res.sendStatus(404);
  res.type("application/x-x509-ca-cert").send(
    readFileSync("data/certificat.crt"),
  );
});
app.use(express.static("dist"));

const port = Number(Deno.env.get("OPTYMO_PORT") || 8000);
app.listen(port);
console.log(`Server is running on http://localhost:${port}`);
// HTTPS en plus : iOS n'active le service worker que sur une connexion sûre.
if (existsSync("data/serveur.key")) {
  createServer({
    key: readFileSync("data/serveur.key"),
    cert: readFileSync("data/serveur.crt"),
  }, app).listen(port + 443);
  console.log(`HTTPS on https://localhost:${port + 443}`);
}
