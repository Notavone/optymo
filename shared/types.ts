export type OptymoItrObj = {
  ligne: string;
  course: string; // urbain : destination ; suburbain : numéro de course ("23023")
  pupitre: string;
  horodate: string; // "21/12/2026 10:41"
  lat: string;
  lng: string;
  icone?: string; // urbain seulement
  trajet?: string; // suburbain seulement : "Aéroparc/République"
};

export type OptmymoItrFullObj = {
  [index: string]: OptymoItrObj;
};

/** Arrêt suburbain, lu dans l'horaire officiel (server/suburb.ts) : Optymo n'y annonce aucun temps d'attente. */
export const isSubStop = (code: string) => code.startsWith("sub-");

export type Coords = { lat: string | number; lng: string | number };
export type Arret = Coords & { nom?: string };

export type OptmymoLigneObj = {
  shape_id: string;
  color: string;
  path: Arret[];
};

export type Passage = {
  rank: number;
  ligne: string;
  destination: string;
  raw: string;
  eta_at: string | null; // ISO
};
