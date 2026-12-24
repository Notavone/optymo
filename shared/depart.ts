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
  // `gap` : ms entre la descente du bus précédent et cet arrêt, 0 pour le premier.
  buses: {
    id: string;
    midnight: number;
    on: number;
    off: number;
    gap: number;
  }[];
};

export function departOf(trip: Trip): DepartRequest {
  const buses: DepartRequest["buses"] = [];
  let way = 0, lead = 0, bike = false;
  for (const leg of trip.legs) {
    if (leg.kind === "bus") {
      if (!buses.length) lead = way;
      buses.push({ ...leg.run, gap: buses.length ? way : 0 });
      way = 0;
    } else {
      way += Date.parse(leg.end) - Date.parse(leg.start);
      bike ||= !buses.length && leg.kind !== "walk";
    }
  }
  return {
    trip: trip.id,
    start: trip.start,
    lead,
    follows: buses.length > 0 && !bike,
    buses,
  };
}

const SAME_MS = 2 * 60_000;
/**
 * Même départ, d'un calcul à l'autre. Vers un bus, l'heure suit nos prévisions : c'est la durée du chemin qui compte (la
 * position de l'appareil bouge un peu). `Trip.id` ne dit pas d'où l'on part, et tous les trajets à pied d'un jour ont le même.
 */
export const sameDepart = (a: Depart, b: Depart) =>
  a.trip === b.trip && a.follows === b.follows &&
  Math.abs(
      a.follows ? a.lead - b.lead : Date.parse(a.start) - Date.parse(b.start),
    ) < SAME_MS;
