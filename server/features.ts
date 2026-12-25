import type { Shape } from "./collector.ts";
import type { External } from "./external.ts";
import {
  dayFold,
  emptyGbm,
  FOLDS,
  type Gbm,
  predictGbm,
  trainGbm,
} from "./ml.ts";
import { type Nn, predictNn, trainNn } from "./nn.ts";
import {
  type ArrivalRow,
  type Model,
  type SegmentFactor,
  segmentsOf,
  segmentTime,
  slotOf,
  trainModel,
} from "./predictor.ts";
import { findTrip, type Timetable, type Trip } from "./timetable.ts";

// Correction ML des temps de parcours : pour chaque segment, le modèle apprend log(temps réel / temps du modèle de
// médianes) à partir de ce qui est connu au moment de la prévision (allure récente du réseau, de la ligne, du segment et
// du bus, retard sur l'horaire, météo, calendrier, perturbations). Une correction nulle redonne le modèle de médianes.

export const FEATURES = [
  "heure",
  "jour",
  "distance",
  "log_base",
  "horizon",
  "allure_segment_15",
  "allure_ligne_30",
  "allure_reseau_30",
  "allure_bus",
  "retard_horaire",
  "pluie",
  "neige",
  "temperature",
  "ferie",
  "vacances",
  "perturbation_ligne",
  "arret_saute",
] as const;

const CLIP = 1; // log-ratio borné à [-1, 1] : un trou de données ne fait pas d'un segment un bouchon de 3 h
const MAX_CORRECTION = 0.7; // facteur appliqué borné à [×0,5, ×2]
const HORIZONS_MIN = [0, 5, 10, 20]; // délais d'anticipation simulés à l'entraînement
const MAX_SAMPLES = 100_000; // shortcut: au-delà, un segment sur n de toute la période (entraînement ≈ 6 s), à revoir si la précision plafonne
const HALF_LIFE_MS = 7 * 86_400_000; // récence : un segment d'il y a 7 jours pèse moitié moins

const clip = (x: number) => Math.max(-CLIP, Math.min(CLIP, x));
const PARIS = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const parisHours = new Map<number, { day: string; hour: number }>(); // heure epoch -> jour et heure pleine à Paris (cache)
/** "2026-12-21" et heure décimale à Paris. */
export function parisTime(t: number) {
  const h = Math.floor(t / 3600_000);
  let c = parisHours.get(h);
  if (!c) {
    const p = Object.fromEntries(
      PARIS.formatToParts(h * 3600_000).map((x) => [x.type, x.value]),
    );
    parisHours.set(
      h,
      c = { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) },
    );
  }
  // Le décalage de Paris est d'un nombre entier d'heures : les minutes sont celles d'UTC.
  return { day: c.day, hour: c.hour + (Math.floor(t / 60_000) - h * 60) / 60 };
}

/** Segment parcouru : fin, clé, ligne, bus et log-ratio réel / modèle. */
export type PaceObs = {
  end: number;
  key: string;
  ligne: string;
  bus: string;
  lr: number;
};

type Series = { ends: number[]; cum: number[] };
/** Index des allures observées, pour des moyennes sur fenêtre glissante en O(log n). */
export type PaceIndex = { groups: Map<string, Series> };

export function paceIndex(obs: PaceObs[]): PaceIndex {
  const groups = new Map<string, Series>();
  const add = (k: string, o: PaceObs) => {
    const s = groups.get(k) ?? groups.set(k, { ends: [], cum: [0] }).get(k)!;
    s.ends.push(o.end), s.cum.push(s.cum.at(-1)! + o.lr);
  };
  for (const o of [...obs].sort((a, b) => a.end - b.end)) {
    add("net", o),
      add(`l|${o.ligne}`, o),
      add(`s|${o.key}`, o),
      add(`b|${o.bus}`, o);
  }
  return { groups };
}

const firstAfter = (xs: number[], t: number) => {
  let lo = 0, hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};
/** Moyenne des log-ratios du groupe finis dans ]q - win, q] ; NaN sous `minN` observations. */
export function windowMean(
  ix: PaceIndex,
  group: string,
  q: number,
  winMs: number,
  minN = 1,
) {
  const s = ix.groups.get(group);
  if (!s) return NaN;
  const a = firstAfter(s.ends, q - winMs), b = firstAfter(s.ends, q);
  return b - a >= minN ? (s.cum[b] - s.cum[a]) / (b - a) : NaN;
}
/** Moyenne des `k` derniers log-ratios du groupe finis avant q (sur 30 min au plus) ; NaN s'il n'y en a pas. */
export function lastMean(ix: PaceIndex, group: string, q: number, k = 3) {
  const s = ix.groups.get(group);
  if (!s) return NaN;
  const b = firstAfter(s.ends, q);
  let a = Math.max(0, b - k);
  while (a < b && s.ends[a] <= q - 30 * 60_000) a++;
  return b > a ? (s.cum[b] - s.cum[a]) / (b - a) : NaN;
}

const PACE_LAST = 5; // derniers passages retenus par segment
const PACE_MS = 60 * 60_000;
const PACE_AHEAD_MS = 5 * 60_000; // en deçà, les médianes seules étaient plus justes de 2 à 3 s
const PACE_PRIOR = 3; // poids, en passages, de la durée habituelle
/**
 * Allure récente : chaque segment devant le bus prend la durée qu'ont mise les derniers bus à le parcourir, toutes lignes
 * confondues, mêlée à sa durée habituelle. Moyenne des rapports et non de leurs logs : elle compense en partie une somme de
 * médianes, trop courte sur un long trajet. Rejeu des 22 et 23 décembre 2026 : p90 meilleur les deux jours au-delà de 10 min.
 */
export const paceFactor =
  (pace: PaceIndex, shape: Shape, q: number): SegmentFactor => (i, start) => {
    if (start < q + PACE_AHEAD_MS) return 1;
    const s = pace.groups.get(
      `s|${shape.stops[i].code}|${shape.stops[i + 1].code}`,
    );
    if (!s) return 1;
    let sum = PACE_PRIOR, n = PACE_PRIOR;
    const b = firstAfter(s.ends, q);
    for (
      let k = b - 1;
      k >= Math.max(0, b - PACE_LAST) && s.ends[k] > q - PACE_MS;
      k--, n++
    ) sum += Math.exp(s.cum[k + 1] - s.cum[k]);
    return sum / n;
  };

/** Retard (min) sur l'horaire à chaque passage d'un bus ("pupitre|course"), trié par heure ; NaN si inconnu. */
export type DelayIndex = Map<string, { t: number[]; delay: number[] }>;

/**
 * Retards de passages triés par (pupitre, t). La course théorique est trouvée une fois, au premier passage de chaque
 * course de bus : recherchée à chaque position, c'était la plus proche, donc un bus très en retard semblait à l'heure
 * sur la course suivante. Même calcul à l'entraînement et en direct.
 */
export function delayIndex(
  arrivals: ArrivalRow[],
  shapes: Map<string, Shape>,
  timetable: Timetable | null,
): DelayIndex {
  const out: DelayIndex = new Map();
  let trip: Trip | null = null;
  for (let k = 0; k < arrivals.length; k++) {
    const a = arrivals[k], p = arrivals[k - 1];
    const shape = shapes.get(a.shape_id);
    if (!shape) continue;
    if (
      !p || p.pupitre !== a.pupitre || p.course !== a.course ||
      p.shape_id !== a.shape_id || a.t - p.t > 20 * 60_000
    ) {
      const s = shape.stops.find((x) => x.code === a.stop_code);
      trip = s ? findTrip(timetable, shape, s.along, a.t) : null;
    }
    const sched = trip?.times.get(a.stop_code),
      bus = `${a.pupitre}|${a.course}`;
    const d = out.get(bus) ?? out.set(bus, { t: [], delay: [] }).get(bus)!;
    d.t.push(a.t), d.delay.push(sched ? (a.t - sched.arr) / 60_000 : NaN);
  }
  return out;
}
/** Retard au dernier passage du bus connu à q (de moins de 30 min) ; NaN sinon. */
export function delayAt(ix: DelayIndex, bus: string, q: number) {
  const d = ix.get(bus);
  const k = d ? firstAfter(d.t, q) - 1 : -1;
  return k >= 0 && d!.t[k] > q - 30 * 60_000 ? d!.delay[k] : NaN;
}

/** Contexte connu au moment de la prévision. */
export type Ctx = {
  model: Model;
  pace: PaceIndex;
  delays: DelayIndex;
  ext: External;
};
export type BusState = { bus: string; delay: number }; // bus = "pupitre|course"

/** Variables du segment `i` -> `i + 1` de `shape`, parcouru à partir de `start`, vu à l'instant `q` (q <= start). */
export function segmentFeatures(
  c: Ctx,
  shape: Shape,
  i: number,
  startMs: number,
  q: number,
  st: BusState,
): number[] {
  const start = Math.round(startMs);
  const { day, hour } = parisTime(start);
  const slot = slotOf(start);
  const base = segmentTime(c.model, shape, i, slot).ms;
  const a = shape.stops[i].code, b = shape.stops[i + 1].code;
  const key = `${a}|${b}`;
  const w = c.ext.weather.get(Math.floor(start / 3600_000));
  // Une panne de positions ne ralentit pas les bus.
  const active = c.ext.disruptions.filter((d) =>
    d.kind !== "panne" && d.from <= q && q <= d.to
  );
  return [
    hour,
    slot.startsWith("dim") ? 2 : slot.startsWith("sam") ? 1 : 0,
    shape.stops[i + 1].along - shape.stops[i].along,
    Math.log(base),
    (start - q) / 60_000,
    windowMean(c.pace, `s|${key}`, q, 15 * 60_000),
    windowMean(c.pace, `l|${shape.ligne}`, q, 30 * 60_000, 3),
    windowMean(c.pace, "net", q, 30 * 60_000, 5),
    lastMean(c.pace, `b|${st.bus}`, q),
    st.delay,
    w?.[0] ?? NaN,
    w?.[1] ?? NaN,
    w?.[2] ?? NaN,
    c.ext.holidays.has(day) ? 1 : 0,
    c.ext.vacations.some(([s, e]) => s <= start && start < e) ? 1 : 0,
    active.filter((d) => !d.stop && d.lignes.includes(shape.ligne)).length,
    active.some((d) =>
        d.shape === shape.shape_id && (d.stop === a || d.stop === b)
      )
      ? 1
      : 0,
  ];
}

/**
 * Allures observées sur des passages triés par (pupitre, t), relatives au modèle de médianes (ou à celui de leur jour).
 * Seuls les segments dont le modèle a un historique comptent : rapportée à distance / vitesse, l'allure ne dit rien du
 * trafic, et le ML apprenait sur cette référence des corrections qu'il appliquait ensuite aux médianes.
 */
export function paceObs(
  model: Model | ((t: number) => Model),
  arrivals: ArrivalRow[],
  shapes: Map<string, Shape>,
) {
  const modelAt = typeof model === "function" ? model : () => model;
  return segmentsOf(arrivals, shapes).flatMap((s) => {
    const base = segmentTime(modelAt(s.a.t), s.shape, s.i, slotOf(s.a.t));
    if (!base.learned) return [];
    const obs: PaceObs = {
      end: s.b.t,
      key: `${s.a.stop_code}|${s.b.stop_code}`,
      ligne: s.shape.ligne,
      bus: `${s.a.pupitre}|${s.a.course}`,
      lr: clip(Math.log(s.dt / base.ms)),
    };
    return [{ seg: s, obs }];
  });
}

export type MlModel = {
  gbm: Gbm;
  samples: number;
  validLoss: number | null;
  baseLoss: number | null;
  trainedAt: number;
};
export const emptyMl = (): MlModel => ({
  gbm: emptyGbm(),
  samples: 0,
  validLoss: null,
  baseLoss: null,
  trainedAt: 0,
});

export type Samples = {
  X: number[][]; // FEATURES
  ids: string[][]; // ligne et segment, pour le réseau de neurones
  y: number[];
  w: number[];
  order: number[];
};

/**
 * Échantillons d'entraînement tirés de passages triés par (pupitre, t), pour les arbres comme pour le réseau.
 * Chaque segment donne un échantillon par délai d'anticipation (0, 5, 10, 20 min) : variables vues à `début - délai`.
 * Médianes de référence (cible, allures, log_base) apprises sans le jour de l'échantillon (`dayFold`) : apprises avec,
 * elles incluent le temps à prévoir. Les segments sans historique hors de leur jour sont écartés (`paceObs`) : avec un
 * seul jour de données, le modèle reste vide et les prévisions sont celles des médianes.
 */
export function mlSamples(
  arrivals: ArrivalRow[],
  shapes: Map<string, Shape>,
  timetable: Timetable | null,
  ext: External,
  now: number,
): Samples {
  const folds = Array.from(
    { length: FOLDS },
    (_, f) => trainModel(arrivals.filter((a) => dayFold(a.t) !== f), shapes),
  );
  const all = paceObs((t) => folds[dayFold(t)], arrivals, shapes);
  const pace = paceIndex(all.map((x) => x.obs));
  const delays = delayIndex(arrivals, shapes, timetable);
  const ctxs: Ctx[] = folds.map((model) => ({ model, pace, delays, ext }));
  const X: number[][] = [],
    ids: string[][] = [],
    y: number[] = [],
    w: number[] = [],
    order: number[] = [];
  // Répartis sur toute la période : les plus récents seuls couvraient 2 jours, sans week-end ni jour férié à apprendre.
  const step = Math.ceil(all.length * HORIZONS_MIN.length / MAX_SAMPLES);
  for (const { seg, obs } of all.filter((_, i) => i % step === 0)) {
    for (const h of HORIZONS_MIN) {
      const q = seg.a.t - h * 60_000;
      X.push(
        segmentFeatures(ctxs[dayFold(seg.a.t)], seg.shape, seg.i, seg.a.t, q, {
          bus: obs.bus,
          delay: delayAt(delays, obs.bus, q),
        }),
      );
      ids.push([obs.ligne, obs.key]);
      y.push(obs.lr);
      w.push(Math.pow(0.5, (now - obs.end) / HALF_LIFE_MS));
      order.push(obs.end);
    }
  }
  return { X, ids, y, w, order };
}

/** Entraîne la correction par arbres ; `samples` : déjà calculés, s'ils servent aussi au réseau. */
export function trainMl(
  arrivals: ArrivalRow[],
  shapes: Map<string, Shape>,
  timetable: Timetable | null,
  ext: External,
  now: number,
  samples = mlSamples(arrivals, shapes, timetable, ext, now),
): MlModel {
  const { X, y, w, order } = samples;
  const r = trainGbm(X, y, w, order);
  return {
    gbm: r.model,
    samples: y.length,
    validLoss: r.validLoss,
    baseLoss: r.baseLoss,
    trainedAt: now,
  };
}

// Le réseau reçoit l'heure en sinus et cosinus : 23 h 59 et 0 h 01 se suivent.
const nnInput = ([hour, ...rest]: number[]) => [
  Math.sin(hour * Math.PI / 12),
  Math.cos(hour * Math.PI / 12),
  ...rest,
];

/**
 * Correction par réseaux de neurones (nn.ts), apprise sur les mêmes échantillons que les arbres. Backtest seulement.
 * Moyenne de 3 réseaux au départ différent : seul, un réseau dépendait trop de son tirage.
 */
export function trainBusNn({ X, ids, y, w, order }: Samples) {
  const inputs = X.map(nnInput);
  return [1, 2, 3].map((seed) =>
    trainNn(inputs, ids, y, w, order, [4, 8], seed)
  );
}

/** Facteur de chaque segment d'une prévision faite à `t`, d'après la correction (log-ratio) `of` de ses variables. */
const factorOf = (
  c: Ctx,
  shape: Shape,
  t: number,
  bus: string,
  of: (x: number[], i: number) => number,
): SegmentFactor => {
  const st = { bus, delay: delayAt(c.delays, bus, t) };
  return (i, start) => {
    const x = segmentFeatures(c, shape, i, Math.max(start, t), t, st);
    return Math.exp(
      Math.max(-MAX_CORRECTION, Math.min(MAX_CORRECTION, of(x, i))),
    );
  };
};

/** Correction ML d'une prévision faite à `t` pour un bus sur `shape`, à passer à `predict`. */
export function mlFactor(
  ml: MlModel,
  c: Ctx,
  shape: Shape,
  t: number,
  bus: string,
): SegmentFactor | undefined {
  if (!ml.gbm.trees.length) return undefined;
  return factorOf(c, shape, t, bus, (x) => predictGbm(ml.gbm, x));
}

/** Même chose avec la moyenne des réseaux de neurones ; un réseau vide compte pour une correction nulle. */
export function nnFactor(
  nets: Nn[],
  c: Ctx,
  shape: Shape,
  t: number,
  bus: string,
): SegmentFactor | undefined {
  if (nets.every((n) => !n.theta.length)) return undefined;
  return factorOf(
    c,
    shape,
    t,
    bus,
    (x, i) => {
      const input = nnInput(x);
      const ids = [
        shape.ligne,
        `${shape.stops[i].code}|${shape.stops[i + 1].code}`,
      ];
      return nets.reduce((s, n) => s + predictNn(n, input, ids), 0) /
        nets.length;
    },
  );
}
