import type { RideTotal } from "./rides.ts";

// Règles du jeu et réponses de ses routes, communes au serveur (server/game.ts) et au site. Il faut un compte pour jouer.

/** « Il est là » confirmé par le GPS. Au-delà de la limite du jour, il compte encore pour la fiabilité, plus pour les points. */
export const REPORT_POINTS = 10, REPORTS_PER_DAY = 5;

/** Championnats des lignes : une ligne à choisir par jour, par semaine et par mois. */
export const KINDS = ["jour", "semaine", "mois"] as const;
export type Kind = typeof KINDS[number];

/** Duel à un arrêt : l'heure de passage d'un bus, contre Optymo et contre nous. Attente prévue de `min` à `max` minutes. */
export const DUEL = {
  stake: 10,
  gain: 30,
  perDay: 5, // sans frais
  extra: 5, // puis avec `fee` points de frais chacun, perdus même à égalité
  fee: 5,
  min: 3,
  max: 20,
};

/** Prix de base `price` à l'indice des prix `index` (server/game.ts), au multiple de 5. */
export const indexed = (price: number, index: number) =>
  Math.round(price * index / 5) * 5;

/** Une mise sur `CUT` points est détruite au règlement d'un championnat : 10 %, arrondis en dessous. */
export const CUT = 10;

/** Changer de ligne : la hausse du prix depuis l'inscription, sinon on entrerait tôt pour choisir tard, et des frais. */
export const changeCost = (price: number, stake: number, fee: number) =>
  Math.max(0, price - stake) + fee;

/** Ce qui se porte, un à la fois : la forme des bus sur sa carte et le titre de sa page Compte. */
export const WORN = ["bus", "titre"] as const;
export type WornKind = typeof WORN[number];
/** Article de la boutique, au prix de base. `id` : « sorte:nom ». */
export type Item = { id: string; name: string; price: number };
export const SHOP: Item[] = [
  { id: "bus:carre", name: "Carré", price: 300 },
  { id: "bus:losange", name: "Losange", price: 600 },
  { id: "bus:etoile", name: "Étoile", price: 1000 },
  { id: "titre:flaneur", name: "Flâneur", price: 100 },
  { id: "titre:noctambule", name: "Noctambule", price: 200 },
  { id: "titre:pilier", name: "Pilier de l'arrêt", price: 400 },
  { id: "titre:oreille", name: "Oreille du réseau", price: 800 },
  { id: "titre:legende", name: "Légende de Belfort", price: 2000 },
];
/** Cadres d'une ligne du Lignodex, dans l'ordre où ils s'achètent. */
export const FRAMES = [
  { id: "argent", name: "argent", price: 100 },
  { id: "or", name: "or", price: 250 },
] as const;
export const frameId = (ligne: string, frame: string) =>
  `cadre:${ligne}:${frame}`;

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
    fee: number; // frais d'un changement de ligne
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

/** `stake` : mise, sans les frais d'un changement de ligne. `won` : points reçus, null tant que ce n'est pas joué. */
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
  stake: number; // frais compris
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
  duelsLeft: number; // sans frais
  extraDuelsLeft: number; // avec frais
  index: number; // indice des prix du jour, 1 au moins
  seasonEnd: string; // dernier jour de la saison : les points repartent ensuite de zéro
  owned: string[]; // articles achetés
  worn: Partial<Record<WornKind, string>>;
  caught: { ligne: string; n: number }[]; // lignes du Lignodex et signalements confirmés ; 0 : trouvée en trajet ou sur place
  rides: RideTotal[]; // voyages confirmés, par ligne et par station de vélos
};
