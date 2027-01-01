// Trajets proposés par /api/trips, communs au serveur (server/journeys.ts) et au site.

/** Modes proposés. La marche jusqu'à un arrêt ou une station est toujours permise : « pied » propose d'aller à pied de bout en bout. */
export const TRIP_MODES = ["bus", "velo", "monvelo", "pied"] as const;
export type TripMode = typeof TRIP_MODES[number];
export const MAX_TRANSFERS = 4;
/** Modes réellement cherchés : en fauteuil, aucun vélo. */
export const modesFor = (modes: TripMode[], wheelchair: boolean) =>
  wheelchair ? modes.filter((m) => m === "bus" || m === "pied") : modes;

export type TripPoint = { lat: number; lng: number };
/** Territoire de Belfort et ses abords : la zone où nous avons les rues (server/roadMatch.ts). */
export const inZone = ({ lat, lng }: TripPoint) =>
  lat > 47.40 && lat < 47.83 && lng > 6.70 && lng < 7.15;
/** Lieux enregistrés d'un compte (server/places.ts). */
export const PLACE_KINDS = ["maison", "travail"] as const;
export type PlaceKind = typeof PLACE_KINDS[number];
export type SavedPlaces = Record<
  PlaceKind,
  TripPoint & { nom: string } | null
>;
export type TripQuery = {
  from: TripPoint;
  to: TripPoint;
  at: string; // ISO
  arriveBy: boolean;
  modes: TripMode[];
  maxTransfers: number;
  wheelchair: boolean; // accessible en fauteuil
  keep?: { id: string; key: string }; // trajet partagé (`Trip`) : à refaire tel quel, en plus de la recherche
};
export type TripOptions = Pick<
  TripQuery,
  "arriveBy" | "modes" | "maxTransfers" | "wheelchair"
>;

/** Un point de la zone, reçu du site. */
export const isPoint = (p: unknown): p is TripPoint => {
  const { lat, lng } = (p ?? {}) as TripPoint;
  return typeof lat === "number" && typeof lng === "number" &&
    inZone({ lat, lng });
};
/** Des options de recherche, reçues du site. */
export const areOptions = (o: unknown): o is TripOptions => {
  const { arriveBy, modes, maxTransfers, wheelchair } = (o ?? {}) as Partial<
    TripOptions
  >;
  return typeof arriveBy === "boolean" && typeof wheelchair === "boolean" &&
    Array.isArray(modes) && modes.length > 0 &&
    modes.every((m) => TRIP_MODES.includes(m)) &&
    Number.isInteger(maxTransfers) && maxTransfers! >= 0 &&
    maxTransfers! <= MAX_TRANSFERS;
};

/** Bout d'un trajet régulier : un lieu du compte, qui suit alors son adresse, ou un point. */
export type RepeatEnd = PlaceKind | (TripPoint & { nom: string });
/** Trajet régulier d'un compte (server/repeats.ts). */
export type Repeat = TripOptions & {
  from: RepeatEnd;
  to: RepeatEnd;
  days: number[]; // de 1 (lundi) à 7 (dimanche)
  time: string; // « 08:30 », heure de Paris du départ, ou de l'arrivée (`arriveBy`)
};
export type SavedRepeat = Repeat & { id: number; paused: boolean };

/** En fauteuil seulement : ce dont l'accès n'est pas connu (course, arrêt de montée, de descente, chemin). */
export type Unsure = "bus" | "on" | "off" | "path";

/** Tronçon par les rues. `path` : rang dans `TripAnswer.paths`. `approx` : rues inconnues, distance estimée et ligne droite. */
type Street = {
  meters: number;
  path: number;
  approx: boolean;
  unsure?: Unsure[];
};
/** Vélos ou places prévus à l'heure du passage, null si inconnus. `usual` : d'habitude à cette heure, trop loin pour une prévision. `now` : le nombre actuel, supposé inchangé. */
export type Expected = { count: number | null; usual: boolean; now?: boolean };
type Station = { nom: string; code: string };
type Times = { start: string; end: string }; // ISO

export type BusLeg = Times & {
  kind: "bus";
  ligne: string;
  course: string;
  pupitre: string | null; // bus suivi en direct : heures de nos prévisions, sinon de l'horaire théorique
  confidence?: number | null; // % de chances que l'heure de montée prévue soit juste à 2 min près, null si inconnu
  run: { id: string; midnight: number; on: number; off: number }; // course du GTFS, jour de service (ms), rangs de montée et de descente
  stops: (TripPoint & { nom: string; code: string | null; at: string })[]; // de la montée à la descente
  path: number;
  margin: number; // attente (s) à l'arrêt avant le départ
  tight: boolean; // cette attente ne couvre pas un petit retard
  // bus suivant vers le même arrêt, si on rate celui-ci
  next: { ligne: string; course: string; at: string; unsure?: boolean } | null;
  unsure?: Unsure[];
};
export type TripLeg =
  | Times & Street & { kind: "walk" | "own"; to: string | null } // to : nom de l'arrêt ou de la station, null à l'arrivée
  | Times & Street & {
    kind: "bike";
    from: Station & { bikes: Expected };
    to: Station & { places: Expected };
  }
  | BusLeg;

export type Trip = Times & {
  id: string; // stable d'un calcul à l'autre : mêmes courses, mêmes arrêts
  key: string; // de quoi le refaire, pour un lien partagé (server/journeys.ts, `keyOf`)
  walk: number; // s
  bike: number; // s, vélo Optymo ou personnel
  legs: TripLeg[];
  disruptions: { ligne: string; label: string }[];
};
export type TripAnswer = {
  trips: Trip[];
  paths: [number, number][][]; // tracés (lat, lng), une fois chacun : plusieurs trajets prennent souvent la même rue
  timetable: boolean; // faux : aucun horaire de bus publié pour ce jour
};

/** « (3 vélos) », seulement si le nombre est connu et n'est pas l'habituel. */
const stock = ({ count, usual }: Expected, one: string, many: string) =>
  count === null || usual ? "" : ` (${count} ${count > 1 ? many : one})`;

/** Ce qu'il y a à faire ensuite, quand, et pour quelle étape. null : plus rien avant l'arrivée. */
export function nextStep(
  { legs }: Pick<Trip, "legs">,
  now: number,
): { at: string; text: string; leg: TripLeg } | null {
  const stepsOf = (l: TripLeg) => {
    if (l.kind === "bus") {
      return [
        {
          at: l.start,
          text: `ligne ${l.ligne} vers ${l.course}, à ${l.stops[0].nom}`,
        },
        { at: l.end, text: `descendre à ${l.stops.at(-1)!.nom}` },
      ];
    }
    if (l.kind === "bike") {
      return [
        {
          at: l.start,
          text: `prendre un vélo à ${l.from.nom}${
            stock(l.from.bikes, "vélo", "vélos")
          }`,
        },
        {
          at: l.end,
          text: `rendre le vélo à ${l.to.nom}${
            stock(l.to.places, "place annoncée", "places annoncées")
          }`,
        },
      ];
    }
    const verb = l.kind === "walk" ? "marcher" : "rouler";
    return [{ at: l.start, text: `${verb} jusqu'à ${l.to ?? "l'arrivée"}` }];
  };
  return legs.flatMap((leg) => stepsOf(leg).map((s) => ({ ...s, leg })))
    .find((s) => Date.parse(s.at) > now) ?? null;
}
