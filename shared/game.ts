import type { RideTotal } from "./rides.ts";

// Règles du jeu et réponses de ses routes, communes au serveur (server/game.ts) et au site. Il faut un compte pour jouer.

/** « Il est là » confirmé par le GPS. Au-delà de la limite du jour, il compte encore pour la fiabilité, plus pour les points. */
export const REPORT_POINTS = 10, REPORTS_PER_DAY = 5;

/** Championnats des lignes : une ligne à choisir par jour, par semaine et par mois. */
export const KINDS = ["jour", "semaine", "mois"] as const;
export type Kind = typeof KINDS[number];

/** Duel à un arrêt : l'heure de passage d'un bus, contre Optymo et contre nous. Attente prévue de `min` à `max` minutes. */
export const DUEL = { stake: 10, gain: 30, perDay: 5, min: 3, max: 20 };

/** Fiabilité d'un compte (`weightOf`, server/reports.ts), du plus bas au plus haut. */
export const LEVELS = [
  { from: 0, name: "Passager" },
  { from: 0.5, name: "Habitué" },
  { from: 0.7, name: "Éclaireur" },
  { from: 0.85, name: "Copilote" },
];
export const levelOf = (weight: number) =>
  LEVELS.findLast((l) => weight >= l.from)!;

/** Une ligne classée : sa part de bus à l'heure sur la période, d'habitude (30 jours d'avant), et ses passages. */
export type Ranked = {
  ligne: string;
  share: number;
  usual: number;
  n: number;
};
/** Une période, du jour `start` au jour `end` compris (« 2026-12-31 »). */
export type Period = { start: string; end: string };
export type Championship = {
  kind: Kind;
  current: Period & { rows: Ranked[]; pot: number; players: number };
  /** Inscriptions ouvertes : la période en cours, puis la suivante une fois fermées. `rises` : prochaine hausse du prix. */
  entry: Period & {
    price: number;
    rises: string | null;
    closes: string;
    pot: number;
    players: number;
  };
  last: Period & { rows: Ranked[] };
};
export type Championships = {
  all: Championship[];
  lines: string[]; // lignes à choisir : assez de passages pour être classées
  usual: Record<string, number>; // part de bus à l'heure sur 30 jours, lignes urbaines
};

/** `won` : points reçus, null tant que ce n'est pas joué. */
export type Bet = {
  kind: Kind;
  start: string;
  ligne: string;
  stake: number;
  won: number | null;
};
export type Duel = {
  id: number;
  at: string; // le jour seul après 24 h, quand le bus et l'arrêt sont effacés
  ligne: string;
  stake: number;
  guess_at: string;
  model_at: string;
  optymo_at: string;
  passed_at: string | null;
  won: number | null;
};
export type Game = {
  username: string; // le site vérifie que c'est bien le compte qu'il montre
  points: number;
  weight: number;
  trusted: boolean;
  confirmed: number;
  checked: number;
  paidToday: number; // signalements récompensés aujourd'hui
  bets: Bet[];
  duels: Duel[];
  duelsLeft: number;
  caught: { ligne: string; n: number }[]; // lignes du Lignodex et signalements confirmés ; 0 : prise pendant un trajet suivi
  rides: RideTotal[]; // voyages confirmés, par ligne et par station de vélos
};
