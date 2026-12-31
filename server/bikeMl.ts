import { type BikeModel, type BikeObs, forecastBikes, profileAt, trainBikeModel, within } from "./bikePredictor.ts";
import { summarize } from "./backtest.ts";
import type { External } from "./external.ts";
import { parisTime } from "./features.ts";
import { dayFold, emptyGbm, FOLDS, type Gbm, predictGbm, trainGbm } from "./ml.ts";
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

/** Prévision corrigée (bornée par `within`) ; celle de bikePredictor.ts si le modèle ML est vide. */
export function forecastBikesMl(ml: BikeMl, m: BikeModel, series: BikeSeries, ext: External, code: string, available: number, cap: number, t: number, minutes: number) {
  const { base, x } = bikeFeatures(m, series, ext, code, available, cap, t, minutes);
  if (!ml.gbm.trees.length) return base;
  const corr = Math.max(-MAX_CORRECTION, Math.min(MAX_CORRECTION, predictGbm(ml.gbm, x)));
  return within(base + corr * cap, available, cap);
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

/**
 * Entraîne la correction sur les relevés `obs` (avant `now`). La prévision de base de chaque échantillon vient de profils
 * appris sans son jour (4 groupes de jours) : appris avec, le profil contient déjà le relevé à prévoir, et le ML apprenait
 * à lui faire confiance (pire que les profils seuls au backtest). Sans autre jour connu, la base est l'état actuel.
 */
export function trainBikeMl(obs: BikeObs[], ext: External, now: number): BikeMl {
  const series = bikeSeries(obs);
  const folds = Array.from({ length: FOLDS }, (_, f) => trainBikeModel(obs.filter((o) => dayFold(o.t) !== f)));
  const X: number[][] = [], y: number[] = [], w: number[] = [], order: number[] = [];
  const all = anchors(series, -Infinity, now).slice(-Math.ceil(MAX_SAMPLES / BIKE_HORIZONS.length));
  for (const a of all) {
    for (const minutes of BIKE_HORIZONS) {
      const actual = valueAt(series.get(a.code), a.t + minutes * MIN);
      if (Number.isNaN(actual) || !a.cap) continue;
      const { base, x } = bikeFeatures(folds[dayFold(a.t)], series, ext, a.code, a.v, a.cap, a.t, minutes);
      X.push(x), y.push((actual - base) / a.cap), w.push(Math.pow(0.5, (now - a.t) / HALF_LIFE_MS)), order.push(a.t);
    }
  }
  const r = trainGbm(X, y, w, order, { delta: 0.1 });
  return { gbm: r.model, samples: y.length, validLoss: r.validLoss, baseLoss: r.baseLoss, trainedAt: now };
}

/** Ce qui est servi : les vélos actuels, les profils ou la correction ML. */
export type Served = "now" | "model" | "ml";
type Windows = ReturnType<typeof bikeBacktest>[];

/**
 * Le modèle à servir : une erreur moyenne sous celle de l'état actuel sur toutes les fenêtres, 100 prévisions au moins par
 * fenêtre ; le ML doit aussi battre les profils. Sinon l'état actuel : fin décembre 2026, aucun modèle ne faisait mieux.
 */
export function serveOf(windows: Windows): Served {
  const beats = (k: "model" | "ml") =>
    windows.length > 0 && windows.every(({ overall: { [k]: r, persistence: p } }) => !!r && !!p && r.n >= 100 && r.mae < p.mae);
  const mlWins = windows.every(({ ml, overall: { model: m, ml: l } }) => ml.trees > 0 && !!m && !!l && l.mae < m.mae);
  return beats("ml") && mlWins ? "ml" : beats("model") ? "model" : "now";
}

/** Chances qu'il reste un vélo dans une heure : "station|vélos" -> part, et "*|vélos" pour toutes les stations. */
export type BikeChance = Map<string, number>;
export const CHANCE_MAX = 3; // au-delà, une station ne se vide presque jamais en une heure (moins de 1 % des cas)
const CHANCE_MIN = 60; // min
const CHANCE_WEIGHT = 20; // cas de toutes les stations ajoutés à ceux de la station

export function trainBikeChance(obs: BikeObs[]): BikeChance {
  const series = bikeSeries(obs), seen = new Map<string, { n: number; left: number }>();
  for (const a of anchors(series, -Infinity, Infinity)) {
    if (a.v < 1 || a.v > CHANCE_MAX) continue;
    const later = valueAt(series.get(a.code), a.t + CHANCE_MIN * MIN);
    if (Number.isNaN(later)) continue;
    for (const k of [`${a.code}|${a.v}`, `*|${a.v}`]) {
      const s = seen.get(k) ?? seen.set(k, { n: 0, left: 0 }).get(k)!;
      s.n++, s.left += later > 0 ? 1 : 0;
    }
  }
  return new Map([...seen].map(([k, s]) => {
    const all = seen.get(`*|${k.split("|")[1]}`)!, p = all.left / all.n;
    return [k, (s.left + CHANCE_WEIGHT * p) / (s.n + CHANCE_WEIGHT)];
  }));
}

/** null à 0 vélo ou au-dessus de `CHANCE_MAX`, et sans historique. */
export const chanceOf = (m: BikeChance, code: string, available: number) => m.get(`${code}|${available}`) ?? m.get(`*|${available}`) ?? null;

const mae = (errs: number[]) => (errs.length ? errs.reduce((s, e) => s + Math.abs(e), 0) / errs.length : null);

/**
 * Backtest vélos : profils et correction ML appris sur [from, split[, puis prévisions à +15/+30/+60 min depuis chaque point
 * de départ de [split, to[ dont l'issue est connue. Erreur = réel - prévu, en vélos ; `mae` = erreur absolue moyenne
 * (les vélos sont entiers : la médiane est souvent la même pour tous). `persistence` = l'état actuel, sans modèle.
 * `chance` : erreur quadratique moyenne de « il reste un vélo dans une heure », selon l'état actuel (oui) et `trainBikeChance`,
 * sur les seuls cas où elle est affichée (1 à 3 vélos).
 */
export function bikeBacktest(obs: BikeObs[], ext: External, from: number, split: number, to: number) {
  const train = obs.filter((o) => o.t >= from && o.t < split);
  const m = trainBikeModel(train);
  const ml = trainBikeMl(train, ext, split);
  const chances = trainBikeChance(train), chance = { n: 0, now: 0, table: 0 };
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
      const p = minutes === CHANCE_MIN ? chanceOf(chances, a.code, a.v) : null;
      if (p !== null) {
        const left = actual > 0 ? 1 : 0;
        chance.n++, chance.now += (1 - left) ** 2, chance.table += (p - left) ** 2;
      }
      for (const n of names) add("all", n, actual - preds[n]), add(String(minutes), n, actual - preds[n]);
    }
  }
  const near = (errs: number[]) => 100 * errs.filter((e) => Math.abs(e) <= 1).length / errs.length;
  const row = (key: string) => {
    const g = errs.get(key);
    return { key, ...Object.fromEntries(names.map((n) => [n, g && g[n].length ? { ...summarize(g[n])!, mae: mae(g[n])!, within1: near(g[n]) } : null])) } as
      & { key: string }
      & Record<(typeof names)[number], (ReturnType<typeof summarize> & { mae: number; within1: number }) | null>;
  };
  return {
    from: new Date(from).toISOString(), split: new Date(split).toISOString(), to: new Date(to).toISOString(),
    ml: { samples: ml.samples, trees: ml.gbm.trees.length },
    chance: { n: chance.n, now: chance.now / chance.n, table: chance.table / chance.n }, // NaN sans aucun cas
    overall: row("all"),
    byHorizon: BIKE_HORIZONS.map((h) => row(String(h))),
  };
}
