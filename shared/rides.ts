import { nearest } from "./bikes.ts";
import { busesAround, SURE_M } from "./busTrack.ts";
import {
  haversineDistance,
  measure,
  passesOnPath,
  pointAt,
} from "./geoUtils.ts";
import type { Trip, TripAnswer, TripPoint } from "./trips.ts";

// Voyages comptés au Lignodex : les étapes en bus ou à vélo Optymo d'un trajet suivi, une fois confirmées par la position de
// l'appareil. La comparaison se fait dans le navigateur : ni la position ni le trajet ne partent au serveur.

/** Une ligne prise, ou une station où un vélo est pris (`prise`) ou rendu (`retour`) : une étape à vélo donne les deux. */
export const RIDE_KINDS = ["ligne", "prise", "retour"] as const;
export type Ride = {
  kind: typeof RIDE_KINDS[number];
  code: string; // numéro de la ligne ou code de la station
  seconds: number;
  meters: number;
};
/** Totaux d'un compte : `n` voyages, 0 pour une ligne ou une station (`prise`) seulement trouvée sur place. */
export type RideTotal = Ride & { n: number };
/** Codes des stations trouvées : vélo pris ou rendu, ou visite. */
export const stationsOf = (rides: RideTotal[]) =>
  new Set(rides.filter((r) => r.kind !== "ligne").map((r) => r.code));
/** Voyages confirmés d'un trajet suivi. `id` : tiré au hasard, pour ne jamais le compter deux fois. */
export type Rode = { id: string; rides: Ride[] };

/**
 * Ce que la position a montré de chaque étape, par rang : en mètres le long de son tracé, le point le plus en arrière et la plus
 * grande avance depuis lui, et l'heure de fin la plus tardive : un bus en retard arrivé au terminus reprend son heure théorique. Aucune coordonnée : ce suivi reste sur l'appareil, qui peut être prêté.
 */
export type Seen = Record<
  number,
  { low: number; far: number; end: number; rides?: Ride[] }
>;

// Choisis, pas mesurés : aucun trajet confirmé à ce jour.
const NEAR_M = 100, ACCURACY_M = 100, AWAY_M = 200;
const BEFORE_MS = 5 * 60_000, AFTER_MS = 10 * 60_000;
const PART = 0.5; // part de l'étape à parcourir : attendre à l'arrêt ne suffit pas, la montée et la descente si

type LatLng = { lat: number; lng: number };
/**
 * Ce qu'une visite permet de trouver : la station de vélos la plus proche, à 100 m au plus, et les lignes des bus à 200 m au plus
 * (leur place est estimée, avec 207 m d'erreur au p90). null si la position est trop imprécise.
 */
export function onSite<
  S extends LatLng & { code: string },
  B extends LatLng & {
    ligne: string;
    estimated: LatLng | null;
    parked: boolean;
  },
>(at: TripPoint & { accuracy: number }, stations: S[], buses: B[]) {
  if (at.accuracy > ACCURACY_M) return null;
  const { found } = busesAround(
    at,
    at.accuracy,
    buses.filter((b) => !b.parked),
  );
  return {
    station: nearest(stations, at).find((x) => x.m <= NEAR_M)?.s ?? null,
    lignes: [
      ...new Set(found.filter((x) => x.m <= SURE_M).map((x) => x.bus.ligne)),
    ],
  };
}

type Shown = { trip: Pick<Trip, "legs">; paths: TripAnswer["paths"] };

/** Étapes à confirmer à l'instant `now`, par rang. */
export const toProve = (seen: Seen, { trip }: Shown, now: number) =>
  trip.legs.flatMap((leg, i) =>
    (leg.kind === "bus" || leg.kind === "bike") && !seen[i]?.rides &&
      now >= Date.parse(leg.start) - BEFORE_MS &&
      now <= Math.max(Date.parse(leg.end), seen[i]?.end ?? 0) + AFTER_MS
      ? [{ leg, i }]
      : []
  );

/** `seen` après une position de l'appareil. */
export function track(
  seen: Seen,
  shown: Shown,
  at: TripPoint & { accuracy: number },
  now: number,
): Seen {
  if (at.accuracy > ACCURACY_M) return seen;
  const out = { ...seen };
  for (const { leg, i } of toProve(seen, shown, now)) {
    const path = (shown.paths[leg.path] ?? []).map(([lat, lng]) => ({
      lat,
      lng,
    }));
    const last = seen[i] ? seen[i].low + seen[i].far : 0;
    // Le tracé repasse par là : le passage le plus proche du dernier point atteint, pour ne rien confirmer à tort.
    const [pass] = passesOnPath(path, at).filter((p) => p.offset <= NEAR_M)
      .sort((a, b) => Math.abs(a.along - last) - Math.abs(b.along - last));
    if (!pass) continue;
    const from = Math.min(seen[i]?.low ?? Infinity, pass.along);
    const line = measure(path), length = line.lengths.at(-1)!;
    // Tracé qui revient près de l'arrêt : une position imprécise y ferait un bond, sans que l'usager soit parti.
    const start = pointAt(line, from);
    if (
      pass.along - from > 2 * AWAY_M &&
      haversineDistance(at.lat, at.lng, start.lat, start.lng) < AWAY_M
    ) continue;
    const far = Math.max(seen[i]?.far ?? 0, pass.along - from);
    const end = Math.max(seen[i]?.end ?? 0, Date.parse(leg.end));
    out[i] = { low: from, far, end };
    if (far < PART * length) continue;
    const seconds = Math.round(
      (Date.parse(leg.end) - Date.parse(leg.start)) / 1000,
    );
    const ride = (kind: Ride["kind"], code: string, m: number): Ride => ({
      kind,
      code,
      seconds,
      meters: Math.round(m),
    });
    out[i].rides = leg.kind === "bus" ? [ride("ligne", leg.ligne, length)] : [
      ride("prise", leg.from.code, leg.meters),
      ride("retour", leg.to.code, leg.meters),
    ];
  }
  return out;
}
