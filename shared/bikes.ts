// Vélos : calculs du site, sans rien de Deno.
import { haversineDistance } from "./geoUtils.ts";

type Point = { lat: number; lng: number };

/** Places annoncées pour rendre un vélo ; une station peut en accepter davantage. null sans relevé récent. */
export const freeDocks = (
  s: { available: number | null; capacity: number | null },
) =>
  s.available === null || s.capacity === null
    ? null
    : Math.max(0, s.capacity - s.available);

/** Stations retenues par `keep`, de la plus proche à la plus lointaine de `from`, avec leur distance à vol d'oiseau (m). */
export const nearest = <S extends Point>(
  stations: S[],
  from: Point,
  keep: (s: S) => boolean = () => true,
) =>
  stations.filter(keep)
    .map((s) => ({ s, m: haversineDistance(from.lat, from.lng, s.lat, s.lng) }))
    .sort((a, b) => a.m - b.m);

type Reading = { at: string; available: number };

export const GAP_MS = 10 * 60_000; // au-delà, un trou de collecte : on ne sait pas ce qu'il s'y est passé

/** Le moins et le plus de vélos relevés, et le temps passé sans aucun vélo (ms, hors trous de collecte). null sans relevé. */
export function daySummary(history: Reading[]) {
  if (!history.length) return null;
  let emptyMs = 0;
  for (let i = 1; i < history.length; i++) {
    const ms = Date.parse(history[i].at) - Date.parse(history[i - 1].at);
    if (history[i - 1].available === 0 && ms <= GAP_MS) emptyMs += ms;
  }
  const counts = history.map((r) => r.available);
  return { min: Math.min(...counts), max: Math.max(...counts), emptyMs };
}

/** « 40 min », « 1 h 10 », « 6 jours ». */
export function lasting(ms: number) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) {
    const rest = min % 60;
    return `${Math.floor(min / 60)} h${
      rest ? ` ${String(rest).padStart(2, "0")}` : ""
    }`;
  }
  return `${Math.floor(min / 1440)} jours`;
}

const UNSAFE = [
  "Frein avant ne fonctionne pas",
  "Frein arrière ne fonctionne pas",
  "Frein qui frotte sur la roue",
  "Le vélo ne se verrouille pas",
];
const UNSAFE_PARTS = ["Frein", "Levier de frein", "Fourche", "Guidon"];

/** Défaut qui doit faire renoncer au vélo. Parcours guidé : la pièce, entre « › » et « : », pas la zone (« Guidon et commandes »). */
export const isUnsafe = (label: string) =>
  UNSAFE.includes(label) ||
  UNSAFE_PARTS.includes(label.match(/^[^›]+ › ([^:]+) :/)?.[1] ?? "");

/** Alertes d'une station (server/bikeAlerts.ts) : `back`, un vélo est revenu ; `last`, il n'en reste qu'un, ou plus. */
export type BikeAlertKind = "back" | "last";
export type ActiveBikeAlert = {
  id: number;
  code: string;
  nom: string;
  kind: BikeAlertKind;
  until: string;
};

/** Problèmes d'une station signalés par les usagers (server/stationReports.ts) : `take`, aucun vélo ne part ; `return`, on ne peut pas en rendre. */
export type StationProblemKind = "take" | "return";
export type StationProblem = {
  kind: StationProblemKind;
  n: number;
  last: string;
};
