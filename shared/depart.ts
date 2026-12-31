import type { Trip } from "./trips.ts";

// Alerte de départ d'un trajet (server/departAlerts.ts) : ce que le site en dit au serveur, sans lieu ni adresse.

/** De quoi reconnaître un départ. */
export type Depart = {
  trip: string; // `Trip.id`
  start: string; // départ prévu, ISO
  lead: number; // ms du départ au premier bus, attente non comprise ; 0 sans bus
  follows: boolean; // à pied vers un bus : l'heure de partir suit son retard. Sinon (vélo, ou pas de bus), elle est fixe
};
export type DepartRequest = Depart & {
  dock?: string | null; // code de la station où prendre un vélo Optymo avant tout bus ; absent d'un ancien site
  seen: string | null; // passage du premier bus affiché quand on demande l'alerte, ISO
  // `gap` : ms entre la descente du bus précédent et cet arrêt, 0 pour le premier.
  buses: {
    id: string;
    midnight: number;
    on: number;
    off: number;
    gap: number;
  }[];
};
/** Un bus du trajet. Noms et heures de l'horaire officiel : ils restent valables si la course change de numéro. */
export type DepartBus = DepartRequest["buses"][number] & {
  ligne: string;
  course: string;
  from: string;
  to: string;
  code: string | null; // arrêt de montée
  dep: number;
  arr: number;
};
/** Une alerte active ; ses bus portent leur numéro de course actuel. `repeat` : posée par un trajet régulier. */
export type ActiveDepart = Depart & {
  id: number;
  buses: DepartBus[];
  repeat: boolean;
};

export function departOf(trip: Trip): DepartRequest {
  const buses: DepartRequest["buses"] = [];
  let way = 0, lead = 0, bike = false;
  let seen: string | null = null, dock: string | null = null;
  for (const leg of trip.legs) {
    if (leg.kind === "bus") {
      if (!buses.length) [lead, seen] = [way, leg.start];
      buses.push({ ...leg.run, gap: buses.length ? way : 0 });
      way = 0;
    } else {
      way += Date.parse(leg.end) - Date.parse(leg.start);
      bike ||= !buses.length && leg.kind !== "walk";
      if (!buses.length && leg.kind === "bike") dock ??= leg.from.code;
    }
  }
  return {
    trip: trip.id,
    start: trip.start,
    lead,
    follows: buses.length > 0 && !bike,
    dock,
    seen,
    buses,
  };
}

const SAME_MS = 2 * 60_000;
type Known = Depart & {
  buses: Pick<DepartBus, "id" | "midnight" | "on" | "off">[];
};
/**
 * Même départ, d'un calcul à l'autre : mêmes bus, entre les mêmes arrêts. Le reste bouge avec le direct et la position de
 * l'appareil. Sans bus, l'heure : tous les trajets à pied d'un jour ont le même `Trip.id`.
 */
export const sameDepart = (a: Known, b: Known) =>
  a.buses.length === b.buses.length &&
  (a.buses.length
    ? a.buses.every((x, i) =>
      (["id", "midnight", "on", "off"] as const).every((k) =>
        x[k] === b.buses[i][k]
      )
    )
    : a.trip === b.trip &&
      Math.abs(Date.parse(a.start) - Date.parse(b.start)) < SAME_MS);
