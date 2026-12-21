import { type BikeModel, type BikeObs, forecastBikes, profileAt, trainBikeModel } from "./bikePredictor.ts";
import { summarize } from "./backtest.ts";
import type { External } from "./external.ts";
import { parisTime } from "./features.ts";
import { emptyGbm, type Gbm, predictGbm, trainGbm } from "./ml.ts";
import { slotOf } from "./predictor.ts";

// Correction ML des prévisions vélos, sur le principe des bus : le modèle apprend l'écart (en part de la capacité) entre
// les vélos réellement disponibles à +15/+30/+60 min et la prévision de bikePredictor.ts, à partir de ce qui est connu au
// moment de la prévision (tendance récente de la station et du réseau, météo, calendrier). Correction nulle = prévision
// de bikePredictor.ts.

export const BIKE_FEATURES = [
  "heure", "jour", "horizon", "capacite", "remplissage", "prevision_profil", "ecart_profil", "tendance_15",
  "tendance_60", "tendance_reseau_30", "pluie", "neige", "temperature", "ferie", "vacances",
] as const;
export const BIKE_HORIZONS = [15, 30, 60];

const MIN = 60_000;
const TOLERANCE_MS = 3 * MIN; // relevé le plus proche à ±3 min (une station est relue toutes les 2 min)
const ANCHOR_MS = 10 * MIN; // un point de départ par station toutes les 10 min à l'entraînement
const MAX_SAMPLES = 100_000; // shortcut: plafonne aux plus récents (≈ quelques s), à revoir si la précision plafonne
const HALF_LIFE_MS = 7 * 86_400_000;
const MAX_CORRECTION = 0.5; // au plus ± la moitié de la capacité

/** Relevés par station, triés par instant. */
export type BikeSeries = Map<string, { t: number[]; v: number[]; cap: number }>;

export function bikeSeries(obs: BikeObs[]): BikeSeries {
  const out: BikeSeries = new Map();
  for (const o of [...obs].sort((a, b) => a.t - b.t)) {
    const s = out.get(o.station_code) ?? out.set(o.station_code, { t: [], v: [], cap: 0 }).get(o.station_code)!;
    s.t.push(o.t), s.v.push(o.available);
    if (o.capacity) s.cap = o.capacity;
  }
  return out;
}

/** Vélos disponibles au relevé le plus proche de t (à ±3 min), NaN sinon. */
export function valueAt(s: { t: number[]; v: number[] } | undefined, t: number) {
  if (!s) return NaN;
  let lo = 0, hi = s.t.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (s.t[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  let best = NaN, gap = TOLERANCE_MS;
  for (const k of [lo - 1, lo]) {
    if (k >= 0 && k < s.t.length && Math.abs(s.t[k] - t) <= gap) [best, gap] = [s.v[k], Math.abs(s.t[k] - t)];
  }
  return best;
}

/** Variation moyenne (part de la capacité) des stations sur les 30 dernières minutes, à t. */
function networkTrend(series: BikeSeries, t: number) {
  let s = 0, n = 0;
  for (const x of series.values()) {
    const d = (valueAt(x, t) - valueAt(x, t - 30 * MIN)) / (x.cap || 1);
    if (!Number.isNaN(d)) (s += d), n++;
  }
  return n >= 3 ? s / n : NaN;
}

/** Variables de la prévision à `t + minutes` pour une station qui a `available` vélos sur `cap` à `t`. */
export function bikeFeatures(m: BikeModel, series: BikeSeries, ext: External, code: string, available: number, cap: number, t: number, minutes: number) {
  const at = t + minutes * MIN;
  const { day, hour } = parisTime(at);
  const slot = slotOf(at);
  const base = forecastBikes(m, code, available, cap, t, minutes);
  const p0 = profileAt(m, code, t);
  const s = series.get(code);
  const w = ext.weather.get(Math.floor(at / 3600_000));
  const c = cap || 1;
  return {
    base,
    x: [
      hour,
      slot.startsWith("dim") ? 2 : slot.startsWith("sam") ? 1 : 0,
      minutes,
      cap,
      available / c,
      base / c,
      p0 === null ? NaN : (available - p0) / c,
      (available - valueAt(s, t - 15 * MIN)) / c,
      (available - valueAt(s, t - 60 * MIN)) / c,
      networkTrend(series, t),
      w?.[0] ?? NaN,
      w?.[1] ?? NaN,
      w?.[2] ?? NaN,
      ext.holidays.has(day) ? 1 : 0,
      ext.vacations.some(([a, b]) => a <= at && at < b) ? 1 : 0,
    ],
  };
}

export type BikeMl = { gbm: Gbm; samples: number; validLoss: number | null; baseLoss: number | null; trainedAt: number };
export const emptyBikeMl = (): BikeMl => ({ gbm: emptyGbm(), samples: 0, validLoss: null, baseLoss: null, trainedAt: 0 });

/** Prévision corrigée (bornée à [0, capacité]) ; celle de bikePredictor.ts si le modèle ML est vide. */
export function forecastBikesMl(ml: BikeMl, m: BikeModel, series: BikeSeries, ext: External, code: string, available: number, cap: number, t: number, minutes: number) {
  const { base, x } = bikeFeatures(m, series, ext, code, available, cap, t, minutes);
  if (!ml.gbm.trees.length) return base;
  const corr = Math.max(-MAX_CORRECTION, Math.min(MAX_CORRECTION, predictGbm(ml.gbm, x)));
  return Math.round(Math.min(cap, Math.max(0, base + corr * cap)) * 10) / 10;
}

/** Points de départ (station, instant, vélos) espacés de 10 min par station, entre `from` et `to`. */
function anchors(series: BikeSeries, from: number, to: number) {
  const out: { code: string; t: number; v: number; cap: number }[] = [];
  for (const [code, s] of series) {
    let last = -Infinity;
    for (let k = 0; k < s.t.length; k++) {
      if (s.t[k] < from || s.t[k] >= to || s.t[k] - last < ANCHOR_MS) continue;
      last = s.t[k];
      out.push({ code, t: s.t[k], v: s.v[k], cap: s.cap });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

const FOLDS = 4;
const foldOf = (t: number) => Math.floor(t / 86_400_000) % FOLDS; // jour UTC

/**
 * Entraîne la correction sur les relevés `obs` (avant `now`). La prévision de base de chaque échantillon vient de profils
 * appris sans son jour (4 groupes de jours) : appris avec, le profil contient déjà le relevé à prévoir, et le ML apprenait
 * à lui faire confiance (pire que les profils seuls au backtest). Sans autre jour connu, la base est l'état actuel.
 */
export function trainBikeMl(obs: BikeObs[], ext: External, now: number): BikeMl {
  const series = bikeSeries(obs);
  const folds = Array.from({ length: FOLDS }, (_, f) => trainBikeModel(obs.filter((o) => foldOf(o.t) !== f)));
  const X: number[][] = [], y: number[] = [], w: number[] = [], order: number[] = [];
  const all = anchors(series, -Infinity, now).slice(-Math.ceil(MAX_SAMPLES / BIKE_HORIZONS.length));
  for (const a of all) {
    for (const minutes of BIKE_HORIZONS) {
      const actual = valueAt(series.get(a.code), a.t + minutes * MIN);
      if (Number.isNaN(actual) || !a.cap) continue;
      const { base, x } = bikeFeatures(folds[foldOf(a.t)], series, ext, a.code, a.v, a.cap, a.t, minutes);
      X.push(x), y.push((actual - base) / a.cap), w.push(Math.pow(0.5, (now - a.t) / HALF_LIFE_MS)), order.push(a.t);
    }
  }
  const r = trainGbm(X, y, w, order, { delta: 0.1 });
  return { gbm: r.model, samples: y.length, validLoss: r.validLoss, baseLoss: r.baseLoss, trainedAt: now };
}

const mae = (errs: number[]) => (errs.length ? errs.reduce((s, e) => s + Math.abs(e), 0) / errs.length : null);

/**
 * Backtest vélos : profils et correction ML appris sur [from, split[, puis prévisions à +15/+30/+60 min depuis chaque point
 * de départ de [split, to[ dont l'issue est connue. Erreur = réel - prévu, en vélos ; `mae` = erreur absolue moyenne
 * (les vélos sont entiers : la médiane est souvent la même pour tous). `persistence` = l'état actuel, sans modèle.
 */
export function bikeBacktest(obs: BikeObs[], ext: External, from: number, split: number, to: number) {
  const train = obs.filter((o) => o.t >= from && o.t < split);
  const m = trainBikeModel(train);
  const ml = trainBikeMl(train, ext, split);
  const series = bikeSeries(obs.filter((o) => o.t >= from && o.t < to));
  const names = ["persistence", "model", "ml"] as const;
  const errs = new Map<string, Record<(typeof names)[number], number[]>>();
  const add = (k: string, n: (typeof names)[number], e: number) => {
    const g = errs.get(k) ?? errs.set(k, { persistence: [], model: [], ml: [] }).get(k)!;
    g[n].push(e);
  };
  for (const a of anchors(series, split, to)) {
    for (const minutes of BIKE_HORIZONS) {
      const actual = valueAt(series.get(a.code), a.t + minutes * MIN);
      if (Number.isNaN(actual) || !a.cap) continue;
      const preds = {
        persistence: a.v,
        model: forecastBikes(m, a.code, a.v, a.cap, a.t, minutes),
        ml: forecastBikesMl(ml, m, series, ext, a.code, a.v, a.cap, a.t, minutes),
      };
      for (const n of names) add("all", n, actual - preds[n]), add(String(minutes), n, actual - preds[n]);
    }
  }
  const row = (key: string) => {
    const g = errs.get(key);
    return { key, ...Object.fromEntries(names.map((n) => [n, g && g[n].length ? { ...summarize(g[n])!, mae: mae(g[n])! } : null])) } as
      & { key: string }
      & Record<(typeof names)[number], (ReturnType<typeof summarize> & { mae: number }) | null>;
  };
  return {
    from: new Date(from).toISOString(), split: new Date(split).toISOString(), to: new Date(to).toISOString(),
    ml: { samples: ml.samples, trees: ml.gbm.trees.length },
    overall: row("all"),
    byHorizon: BIKE_HORIZONS.map((h) => row(String(h))),
  };
}
