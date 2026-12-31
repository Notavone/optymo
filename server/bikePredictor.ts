import type { Db } from "./db.ts";
import { PRIVATE_STATION } from "./optymo.ts";
import { median, slotOf } from "./predictor.ts";

// Profil de remplissage des stations e-VLS : médiane des vélos disponibles par station et créneau
// (type de jour + heure de Paris), repli sur la médiane de l'heure tous jours confondus, puis de la station.
// Prévision : état actuel + variation habituelle du profil d'ici l'échéance (voir forecastBikes).

const MIN_N = 3; // observations minimales pour faire confiance à une médiane de créneau ou d'heure
const MIN_DAYS = 3; // jours distincts avant de croire qu'une variation du profil se répète

export type BikeObs = { station_code: string; t: number; available: number; capacity?: number };
export type BikeModel = {
  slot: Map<string, number>; // "station|sem|07" -> médiane
  hour: Map<string, number>; // "station|07" -> médiane
  all: Map<string, number>; // station -> médiane
  days: Map<string, number>; // clé de `slot` ou `hour` -> jours distincts observés
};

export function trainBikeModel(obs: BikeObs[]): BikeModel {
  const slot = new Map<string, number[]>(), hour = new Map<string, number[]>(), all = new Map<string, number[]>();
  const days = new Map<string, Set<number>>();
  const push = (m: Map<string, number[]>, k: string, v: number) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  for (const o of obs) {
    const s = slotOf(o.t), day = Math.floor(o.t / 86_400_000);
    for (const [m, k] of [[slot, `${o.station_code}|${s}`], [hour, `${o.station_code}|${s.slice(4)}`]] as const) {
      push(m, k, o.available);
      (days.get(k) ?? days.set(k, new Set()).get(k)!).add(day);
    }
    push(all, o.station_code, o.available);
  }
  const medians = (m: Map<string, number[]>, minN: number) =>
    new Map([...m].filter(([, v]) => v.length >= minN).map(([k, v]) => [k, median(v)]));
  return {
    slot: medians(slot, MIN_N), hour: medians(hour, MIN_N), all: medians(all, 1),
    days: new Map([...days].map(([k, v]) => [k, v.size])),
  };
}

/** Vélos disponibles habituels à l'instant t (ms), null si la station n'a aucun historique. */
export function profileAt(m: BikeModel, code: string, t: number): number | null {
  const s = slotOf(t);
  return m.slot.get(`${code}|${s}`) ?? m.hour.get(`${code}|${s.slice(4)}`) ?? m.all.get(code) ?? null;
}

/** Comme `profileAt`, mais seulement ce qui a été vu sur au moins `MIN_DAYS` jours : ce qu'on peut appeler « d'habitude ». */
export function usualAt(m: BikeModel, code: string, t: number): number | null {
  const s = slotOf(t);
  for (const [map, k] of [[m.slot, `${code}|${s}`], [m.hour, `${code}|${s.slice(4)}`]] as const) {
    const v = map.get(k);
    if (v !== undefined && (m.days.get(k) ?? 0) >= MIN_DAYS) return v;
  }
  return null;
}

/**
 * Borne une prévision, au dixième : de 0 à la capacité, ou aux vélos déjà là s'ils la dépassent. On peut en poser plus que
 * le nombre annoncé (jusqu'à 20 pour 10 places en décembre 2026) ; bornée à la capacité, la prévision en retirait aussitôt.
 */
export const within = (v: number, available: number, capacity: number) =>
  Math.round(Math.min(Math.max(capacity, available), Math.max(0, v)) * 10) / 10;

/**
 * Prévision à now + minutes : état actuel + variation habituelle du profil entre maintenant et l'échéance, lue au même
 * niveau (créneau, sinon heure tous jours) et apprise sur au moins 3 jours ; sinon l'état actuel. Bornée par `within`.
 * L'ancienne formule (profil + écart actuel amorti en 45 min) tirait vers des profils d'un seul jour, ou vers la médiane
 * de la station pour une heure jamais vue : sur 3 fenêtres de test, elle se trompait deux fois plus que l'état actuel.
 */
export function forecastBikes(m: BikeModel, code: string, available: number, capacity: number, now: number, minutes: number) {
  const s0 = slotOf(now), s1 = slotOf(now + minutes * 60_000);
  let v = available;
  for (const [map, k0, k1] of [[m.slot, `${code}|${s0}`, `${code}|${s1}`], [m.hour, `${code}|${s0.slice(4)}`, `${code}|${s1.slice(4)}`]] as const) {
    const p0 = map.get(k0), p1 = map.get(k1);
    if (p0 === undefined || p1 === undefined || (m.days.get(k0) ?? 0) < MIN_DAYS || (m.days.get(k1) ?? 0) < MIN_DAYS) continue;
    v = available + p1 - p0;
    break;
  }
  return within(v, available, capacity);
}

export function loadBikeObs(db: Db, from: string): BikeObs[] {
  return (db.prepare("SELECT station_code, fetched_at, available, capacity FROM bike_status WHERE fetched_at >= ? AND station_code <> ? ORDER BY fetched_at").all(from, PRIVATE_STATION) as {
    station_code: string;
    fetched_at: string;
    available: number;
    capacity: number;
  }[]).map((r) => ({ station_code: r.station_code, t: Date.parse(r.fetched_at), available: r.available, capacity: r.capacity }));
}
