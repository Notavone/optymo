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
// Horaire : un bus ne passe pas plus de 1 min en avance aux arrêts atteints dans plus de 5 min. En deçà, la position GPS
// en dit plus que l'horaire ; plus tôt, le backtest se dégradait sur les délais courts (bus en avance non retenus).
const HOLD_AHEAD_MS = 5 * 60_000;
const HOLD_EARLY_MS = 60_000;

export type Model = {
  seg: Map<string, { median: number; n: number }>; // "shape|de|à" -> médiane ms
  segSlot: Map<string, number>; // "shape|de|à|créneau" -> médiane ms
  speed: Map<string, number>; // shape -> m/s
  trainedOn: number; // nombre de segments observés
};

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

/** Apprend le modèle à partir de passages triés par (pupitre, t). */
export function trainModel(arrivals: ArrivalRow[], shapes: Map<string, Shape>): Model {
  const seg = new Map<string, number[]>();
  const segSlot = new Map<string, number[]>();
  const dist = new Map<string, { d: number; t: number }>();
  const push = (m: Map<string, number[]>, k: string, v: number) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  let n = 0;
  for (let i = 1; i < arrivals.length; i++) {
    const a = arrivals[i - 1], b = arrivals[i];
    if (a.pupitre !== b.pupitre || a.course !== b.course || a.shape_id !== b.shape_id) continue;
    const dt = b.t - a.t;
    if (dt <= 0 || dt > MAX_SEGMENT_MS) continue;
    const stops = shapes.get(a.shape_id)?.stops;
    if (!stops) continue;
    // Seuls les arrêts consécutifs sur le tracé forment un segment.
    const ia = stops.findIndex((s) => s.code === a.stop_code);
    if (ia < 0 || stops[ia + 1]?.code !== b.stop_code) continue;
    const d = stops[ia + 1].along - stops[ia].along;
    if (d / (dt / 1000) > MAX_SPEED) continue; // impossible : tracé qui ne colle pas à la route réelle
    const key = `${a.shape_id}|${a.stop_code}|${b.stop_code}`;
    push(seg, key, dt);
    push(segSlot, `${key}|${slotOf(a.t)}`, dt);
    const s = dist.get(a.shape_id) ?? { d: 0, t: 0 };
    dist.set(a.shape_id, { d: s.d + d, t: s.t + dt });
    n++;
  }
  const medians = (m: Map<string, number[]>, minN: number) =>
    new Map([...m].filter(([, v]) => v.length >= minN).map(([k, v]) => [k, median(v)]));
  return {
    seg: new Map([...seg].map(([k, v]) => [k, { median: median(v), n: v.length }])),
    segSlot: medians(segSlot, MIN_SLOT_N),
    speed: new Map([...dist].filter(([, v]) => v.t > 0).map(([k, v]) => [k, v.d / (v.t / 1000)])),
    trainedOn: n,
  };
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
 * `trip` (course théorique, `findTrip`) : le bus ne quitte pas le terminus avant l'heure, et ne passe pas plus de 1 min
 * en avance aux arrêts atteints dans plus de 5 min.
 */
export function predict(model: Model, shape: Shape, along: number, t: number, target: number, trip?: Trip | null) {
  const stops = shape.stops;
  if (target < 0 || target >= stops.length || stops[target].along < along) return null;
  const slot = slotOf(t);
  const speed = model.speed.get(shape.shape_id) ?? DEFAULT_SPEED;
  let learned = 0, segments = 0;
  const segTime = (i: number) => {
    const key = `${shape.shape_id}|${stops[i].code}|${stops[i + 1].code}`;
    const prior = (stops[i + 1].along - stops[i].along) / speed * 1000;
    segments++;
    const bySlot = model.segSlot.get(`${key}|${slot}`);
    if (bySlot !== undefined) return learned++, bySlot;
    const s = model.seg.get(key);
    if (!s) return prior;
    learned++;
    return (s.n * s.median + PRIOR_WEIGHT * prior) / (s.n + PRIOR_WEIGHT);
  };
  // Dernier arrêt franchi (ou -1 avant le premier arrêt).
  let i = -1;
  while (i + 1 < stops.length && stops[i + 1].along <= along) i++;
  if (i === target) return { eta: t, learned: 1 }; // à l'arrêt
  const hold = (j: number, eta: number) => {
    const s = trip?.times.get(stops[j].code);
    if (!s) return eta;
    if (s.first) return Math.max(eta, s.dep);
    return eta - t >= HOLD_AHEAD_MS ? Math.max(eta, s.dep - HOLD_EARLY_MS) : eta;
  };
  let eta = i >= 0 && along - stops[i].along < 30 ? hold(i, t) : t; // encore au terminus : attend son départ
  if (i < 0) eta += (stops[0].along - along) / speed * 1000;
  else eta += ((stops[i + 1].along - along) / (stops[i + 1].along - stops[i].along || 1)) * segTime(i);
  eta = hold(i + 1, eta);
  for (let j = i + 1; j < target; j++) eta = hold(j + 1, eta + segTime(j));
  return { eta, learned: segments ? learned / segments : 0 };
}
