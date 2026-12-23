// Trajets proposés par /api/trips, communs au serveur (server/journeys.ts) et au site.

/** Modes proposés. La marche jusqu'à un arrêt ou une station est toujours permise : « pied » propose d'aller à pied de bout en bout. */
export const TRIP_MODES = ["bus", "velo", "monvelo", "pied"] as const;
export type TripMode = typeof TRIP_MODES[number];
export const MAX_TRANSFERS = 4;

export type TripPoint = { lat: number; lng: number };
/** Territoire de Belfort et ses abords : la zone où nous avons les rues (server/roadMatch.ts). */
export const inZone = ({ lat, lng }: TripPoint) =>
  lat > 47.40 && lat < 47.83 && lng > 6.70 && lng < 7.15;
export type TripQuery = {
  from: TripPoint;
  to: TripPoint;
  at: string; // ISO
  arriveBy: boolean;
  modes: TripMode[];
  maxTransfers: number;
};

/** Tronçon par les rues. `path` : rang dans `TripAnswer.paths`. `approx` : rues inconnues, distance estimée et ligne droite. */
type Street = { meters: number; path: number; approx: boolean };
/** Vélos ou places prévus à l'heure du passage, null si inconnus. `usual` : d'habitude à cette heure, trop loin pour une prévision. */
export type Expected = { count: number | null; usual: boolean };
type Station = { nom: string; code: string };
type Times = { start: string; end: string }; // ISO

export type BusLeg = Times & {
  kind: "bus";
  ligne: string;
  course: string;
  pupitre: string | null; // bus suivi en direct : heures de nos prévisions, sinon de l'horaire théorique
  stops: (TripPoint & { nom: string; code: string | null; at: string })[]; // de la montée à la descente
  path: number;
  margin: number; // attente (s) à l'arrêt avant le départ
  tight: boolean; // cette attente ne couvre pas un petit retard
  next: { ligne: string; course: string; at: string } | null; // bus suivant vers le même arrêt, si on rate celui-ci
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
