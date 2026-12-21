import type { Shape } from "./collector.ts";
import type { Db } from "./db.ts";
import type { Trip } from "./timetable.ts";

// Modèle de temps de parcours par segment (arrêt -> arrêt suivant sur un tracé), appris sur les passages détectés.
// Temps d'un segment = médiane observée pour le créneau (type de jour + heure) si assez d'observations,
// sinon médiane tous créneaux ramenée vers distance / vitesse moyenne du tracé quand elle repose sur peu d'observations.

const DEFAULT_SPEED = 18 / 3.6; // m/s
const MAX_SPEED = 70 / 3.6; // m/s
const MAX_SEGMENT_MS = 20 * 60_000; // au-delà : bus en pause, terminus, trou de données
const MIN_SLOT_N = 3; // observations minimales pour faire confiance à la médiane d'un créneau
const PRIOR_WEIGHT = 2; // poids (en observations) de l'estimation distance / vitesse

export type Model = {
  seg: Map<string, { median: number; n: number }>; // "shape|de|à" -> médiane ms
  segSlot: Map<string, number>; // "shape|de|à|créneau" -> médiane ms
  speed: Map<string, number>; // shape -> m/s
  trainedOn: number; // nombre de segments observés
};

/** Multiplicateur du temps du segment `i` -> `i + 1`, parcouru à partir de `start` (ms). */
export type SegmentFactor = (i: number, start: number) => number;

export const emptyModel = (): Model => ({ seg: new Map(), segSlot: new Map(), speed: new Map(), trainedOn: 0 });

/** Créneau horaire en heure de Paris : "sem|07", "sam|07", "dim|07". */
export function slotOf(t: number) {
  const z = Temporal.Instant.fromEpochMilliseconds(t).toZonedDateTimeISO("Europe/Paris");
  const day = z.dayOfWeek === 7 ? "dim" : z.dayOfWeek === 6 ? "sam" : "sem";
  return `${day}|${String(z.hour).padStart(2, "0")}`;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

export type ArrivalRow = { pupitre: string; course: string; shape_id: string; stop_code: string; t: number };

export type SegmentObs = { a: ArrivalRow; b: ArrivalRow; shape: Shape; i: number; dt: number; d: number };

/** Segments parcourus (arrêt -> arrêt suivant sur le tracé, même bus et course), à partir de passages triés par (pupitre, t). */
export function segmentsOf(arrivals: ArrivalRow[], shapes: Map<string, Shape>): SegmentObs[] {
  const out: SegmentObs[] = [];
  for (let k = 1; k < arrivals.length; k++) {
    const a = arrivals[k - 1], b = arrivals[k];
    if (a.pupitre !== b.pupitre || a.course !== b.course || a.shape_id !== b.shape_id) continue;
    const dt = b.t - a.t;
    if (dt <= 0 || dt > MAX_SEGMENT_MS) continue;
    const shape = shapes.get(a.shape_id);
    if (!shape) continue;
    // Seuls les arrêts consécutifs sur le tracé forment un segment.
    const i = shape.stops.findIndex((s) => s.code === a.stop_code);
    if (i < 0 || shape.stops[i + 1]?.code !== b.stop_code) continue;
    const d = shape.stops[i + 1].along - shape.stops[i].along;
    if (d / (dt / 1000) > MAX_SPEED) continue; // impossible : tracé qui ne colle pas à la route réelle
    out.push({ a, b, shape, i, dt, d });
  }
  return out;
}

/** Apprend le modèle à partir de passages triés par (pupitre, t). */
export function trainModel(arrivals: ArrivalRow[], shapes: Map<string, Shape>): Model {
  const seg = new Map<string, number[]>();
  const segSlot = new Map<string, number[]>();
  const dist = new Map<string, { d: number; t: number }>();
  const push = (m: Map<string, number[]>, k: string, v: number) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  const obs = segmentsOf(arrivals, shapes);
  for (const { a, b, dt, d } of obs) {
    const key = `${a.shape_id}|${a.stop_code}|${b.stop_code}`;
    push(seg, key, dt);
    push(segSlot, `${key}|${slotOf(a.t)}`, dt);
    const s = dist.get(a.shape_id) ?? { d: 0, t: 0 };
    dist.set(a.shape_id, { d: s.d + d, t: s.t + dt });
  }
  const medians = (m: Map<string, number[]>, minN: number) =>
    new Map([...m].filter(([, v]) => v.length >= minN).map(([k, v]) => [k, median(v)]));
  return {
    seg: new Map([...seg].map(([k, v]) => [k, { median: median(v), n: v.length }])),
    segSlot: medians(segSlot, MIN_SLOT_N),
    speed: new Map([...dist].filter(([, v]) => v.t > 0).map(([k, v]) => [k, v.d / (v.t / 1000)])),
    trainedOn: obs.length,
  };
}

/** Temps (ms) du segment `i` -> `i + 1` de `shape` au créneau `slot`, et s'il vient de l'historique. */
export function segmentTime(model: Model, shape: Shape, i: number, slot: string) {
  const stops = shape.stops;
  const key = `${shape.shape_id}|${stops[i].code}|${stops[i + 1].code}`;
  const prior = (stops[i + 1].along - stops[i].along) / (model.speed.get(shape.shape_id) ?? DEFAULT_SPEED) * 1000;
  const bySlot = model.segSlot.get(`${key}|${slot}`);
  if (bySlot !== undefined) return { ms: bySlot, learned: true };
  const s = model.seg.get(key);
  if (!s) return { ms: prior, learned: false };
  return { ms: (s.n * s.median + PRIOR_WEIGHT * prior) / (s.n + PRIOR_WEIGHT), learned: true };
}

export function loadArrivals(db: Db, from: string, to: string): ArrivalRow[] {
  return (db.prepare(
    `SELECT pupitre, course, shape_id, stop_code, arrived_at FROM arrivals
     WHERE arrived_at >= ? AND arrived_at < ? ORDER BY pupitre, arrived_at`,
  ).all(from, to) as { pupitre: string; course: string; shape_id: string; stop_code: string; arrived_at: string }[])
    .map((r) => ({ ...r, t: Date.parse(r.arrived_at) }));
}

/** Indice du prochain arrêt sur le tracé (-1 si le bus a passé le dernier) : le premier strictement devant lui. */
export const nextStopIndex = (shape: Shape, along: number) => shape.stops.findIndex((s) => s.along > along);

/**
 * Heure d'arrivée prévue (ms) à l'arrêt d'indice `target` de `shape`, pour un bus à `along` m le long du tracé à `t`.
 * null si l'arrêt est déjà dépassé. `learned` = part des segments estimés à partir de l'historique.
 * `trip` (course théorique, `findTrip`) : le bus ne quitte pas le terminus avant l'heure. Retenir aussi les bus en avance
 * aux arrêts suivants aidait certaines heures mais en dégradait d'autres (backtest sur 3 fenêtres) : écarté.
 * `factor` (modèle ML, ml.ts) multiplie le temps de chaque segment, selon son indice et son heure de départ prévue.
 */
export function predict(
  model: Model,
  shape: Shape,
  along: number,
  t: number,
  target: number,
  trip?: Trip | null,
  factor?: SegmentFactor,
) {
  const stops = shape.stops;
  if (target < 0 || target >= stops.length || stops[target].along < along) return null;
  const slot = slotOf(t);
  const speed = model.speed.get(shape.shape_id) ?? DEFAULT_SPEED;
  let learned = 0, segments = 0;
  const segTime = (i: number, start: number) => {
    const s = segmentTime(model, shape, i, slot);
    segments++;
    if (s.learned) learned++;
    return s.ms * (factor?.(i, start) ?? 1);
  };
  // Dernier arrêt franchi (ou -1 avant le premier arrêt).
  let i = -1;
  while (i + 1 < stops.length && stops[i + 1].along <= along) i++;
  if (i === target) return { eta: t, learned: 1 }; // à l'arrêt
  const hold = (j: number, eta: number) => {
    const s = trip?.times.get(stops[j].code);
    return s?.first ? Math.max(eta, s.dep) : eta;
  };
  let eta = i >= 0 && along - stops[i].along < 30 ? hold(i, t) : t; // encore au terminus : attend son départ
  if (i < 0) eta += (stops[0].along - along) / speed * 1000;
  else eta += ((stops[i + 1].along - along) / (stops[i + 1].along - stops[i].along || 1)) * segTime(i, eta);
  eta = hold(i + 1, eta);
  for (let j = i + 1; j < target; j++) eta = hold(j + 1, eta + segTime(j, eta));
  return { eta, learned: segments ? learned / segments : 0 };
}
