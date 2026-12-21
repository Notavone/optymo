import type { Db } from "./db.ts";
import { slotOf } from "./predictor.ts";

// Profil de remplissage des stations e-VLS : médiane des vélos disponibles par station et créneau
// (type de jour + heure de Paris), repli sur la médiane de l'heure tous jours confondus, puis de la station.
// À court terme, l'écart actuel au profil s'estompe exponentiellement.

const MIN_N = 3; // observations minimales pour faire confiance à une médiane de créneau ou d'heure
const DECAY_MIN = 45; // constante de temps (min) de l'écart au profil

export type BikeObs = { station_code: string; t: number; available: number; capacity?: number };
export type BikeModel = {
  slot: Map<string, number>; // "station|sem|07" -> médiane
  hour: Map<string, number>; // "station|07" -> médiane
  all: Map<string, number>; // station -> médiane
};

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

export function trainBikeModel(obs: BikeObs[]): BikeModel {
  const slot = new Map<string, number[]>(), hour = new Map<string, number[]>(), all = new Map<string, number[]>();
  const push = (m: Map<string, number[]>, k: string, v: number) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  for (const o of obs) {
    const s = slotOf(o.t);
    push(slot, `${o.station_code}|${s}`, o.available);
    push(hour, `${o.station_code}|${s.slice(4)}`, o.available);
    push(all, o.station_code, o.available);
  }
  const medians = (m: Map<string, number[]>, minN: number) =>
    new Map([...m].filter(([, v]) => v.length >= minN).map(([k, v]) => [k, median(v)]));
  return { slot: medians(slot, MIN_N), hour: medians(hour, MIN_N), all: medians(all, 1) };
}

/** Vélos disponibles habituels à l'instant t (ms), null si la station n'a aucun historique. */
export function profileAt(m: BikeModel, code: string, t: number): number | null {
  const s = slotOf(t);
  return m.slot.get(`${code}|${s}`) ?? m.hour.get(`${code}|${s.slice(4)}`) ?? m.all.get(code) ?? null;
}

/** Prévision à now + minutes : profil + écart actuel au profil, amorti. Bornée à [0, capacité]. */
export function forecastBikes(m: BikeModel, code: string, available: number, capacity: number, now: number, minutes: number) {
  const p0 = profileAt(m, code, now), p1 = profileAt(m, code, now + minutes * 60_000);
  if (p0 === null || p1 === null) return available;
  const v = p1 + (available - p0) * Math.exp(-minutes / DECAY_MIN);
  return Math.round(Math.min(capacity, Math.max(0, v)) * 10) / 10;
}

export function loadBikeObs(db: Db, from: string): BikeObs[] {
  return (db.prepare("SELECT station_code, fetched_at, available, capacity FROM bike_status WHERE fetched_at >= ? ORDER BY fetched_at").all(from) as {
    station_code: string;
    fetched_at: string;
    available: number;
    capacity: number;
  }[]).map((r) => ({ station_code: r.station_code, t: Date.parse(r.fetched_at), available: r.available, capacity: r.capacity }));
}
