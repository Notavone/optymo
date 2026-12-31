import { useEffect, useSyncExternalStore } from "react";
import type { TripPoint } from "../../shared/trips.ts";
import { createListeners, store, stored, useNow } from "./api.ts";

/**
 * Le trajet que l'usager suit, sur cet appareil. `parts` : son adresse, après « trajet » (route.ts), avec de quoi le refaire.
 * `here` : où était « Ma position » au moment du choix. `lignes` : celles de ses bus, pour le Lignodex. Ni tracé ni étapes : ils
 * diraient où sont Maison et Travail.
 */
export type Followed = { parts: string[]; start: string; end: string; here: TripPoint | null; lignes?: string[] };
const KEY = "optymo-suivi";
const GRACE_MS = 30 * 60_000; // après l'arrivée prévue

function read() {
  const f = stored<Followed>(KEY);
  return Array.isArray(f?.parts) ? f : null;
}
let current = read();
const { notify, subscribe } = createListeners();
// Suivi ou arrêté dans un autre onglet.
addEventListener("storage", (e) => { if (e.key === KEY || e.key === null) { current = read(); notify(); } });

export function follow(f: Followed | null) {
  current = f;
  store(KEY, f);
  notify();
}

// Lignes d'un trajet suivi jusqu'à son arrivée, leur numéro seul, le temps de les ajouter au compte (`useGameAccount`, game.ts).
const CAUGHT = "optymo-lignes";
const readCaught = () => {
  const l = stored<string[]>(CAUGHT);
  return Array.isArray(l) ? l : [];
};
let caught = readCaught();
addEventListener("storage", (e) => { if (e.key === CAUGHT || e.key === null) { caught = readCaught(); notify(); } });
function setCaught(l: string[]) {
  caught = l;
  store(CAUGHT, l);
  notify();
}
export const dropCaught = () => setCaught([]);
export const useCaught = () => useSyncExternalStore(subscribe, () => caught);

/** Fin du suivi. Arrêté avant l'arrivée, le trajet ne laisse rien. */
export function unfollow() {
  if (current?.lignes?.length && Date.now() >= Date.parse(current.end)) setCaught([...new Set([...caught, ...current.lignes])]);
  follow(null);
}
/** Déconnexion : rien ne doit rejoindre le compte suivant. */
export function forget() {
  follow(null);
  dropCaught();
}

export function useFollowed(): Followed | null {
  const f = useSyncExternalStore(subscribe, () => current);
  const over = useNow() > Date.parse(f?.end ?? "") + GRACE_MS;
  useEffect(() => { if (over) unfollow(); }, [over]);
  return over ? null : f;
}

/** `parts` (après « trajet ») est l'adresse du trajet suivi, quelles que soient ses options. */
export const isFollowed = (f: Followed | null, parts: string[] | null) =>
  f !== null && parts !== null && [0, 1, 3].every((i) => f.parts[i] === parts[i]);
