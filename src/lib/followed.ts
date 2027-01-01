import { useEffect, useSyncExternalStore } from "react";
import type { Leave } from "../../shared/depart.ts";
import type { Ring, Rode, Seen } from "../../shared/rides.ts";
import type { TripPoint } from "../../shared/trips.ts";
import { createListeners, store, stored, useNow } from "./api.ts";

/**
 * Le trajet que l'usager suit, sur cet appareil. `parts` : son adresse, après « trajet » (route.ts), avec de quoi le refaire.
 * `here` : où était « Ma position » au moment du choix. `seen` : ce que la position a confirmé (proof.ts), pour le Lignodex ; `id`,
 * tiré au hasard, absent hors HTTPS. `ring`, `leave` : les alertes de descente et de départ de l'application (tracking.ts). Ni tracé ni étapes : ils diraient
 * où sont Maison et Travail.
 */
export type Followed = { parts: string[]; start: string; end: string; here: TripPoint | null; id?: string; seen?: Seen; ring?: Ring; leave?: Leave };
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
/** Change le trajet suivi, s'il y en a un, d'après son dernier état : un rendu de React peut avoir un temps de retard. */
export const updateFollowed = (change: Partial<Followed>) => { if (current) follow({ ...current, ...change }); };
export const followedNow = () => current;
export const onFollowed = subscribe;

/** Avance la confirmation du trajet `id`, sauf si le suivi s'est arrêté pendant que l'appareil cherchait sa position. */
export function mark(id: string, next: (seen: Seen) => Seen) {
  if (current?.id === id) updateFollowed({ seen: next(current.seen ?? {}) });
}

// Voyages confirmés d'un trajet fini, sans date ni lieu, le temps de les ajouter au compte (`useGameAccount`, game.ts).
const RODE = "optymo-voyages";
const readRode = () => {
  const l = stored<Rode[]>(RODE);
  return Array.isArray(l) ? l : [];
};
let rode = readRode();
store("optymo-lignes", null); // lignes en attente du site précédent, non confirmées
addEventListener("storage", (e) => { if (e.key === RODE || e.key === null) { rode = readRode(); notify(); } });
function setRode(l: Rode[]) {
  rode = l;
  store(RODE, l);
  notify();
}
/** `sent` : ceux que le compte a reçus ; un autre a pu s'ajouter pendant l'envoi. */
export const dropRode = (sent: Rode[]) => setRode(rode.filter((r) => !sent.some((s) => s.id === r.id)));
export const useRode = () => useSyncExternalStore(subscribe, () => rode);

/** Fin du suivi : seules les étapes confirmées par la position comptent, même arrêté avant l'arrivée. */
export function unfollow() {
  const id = current?.id, rides = Object.values(current?.seen ?? {}).flatMap((s) => s.rides ?? []);
  if (id && rides.length && !rode.some((r) => r.id === id)) setRode([...rode, { id, rides }]);
  follow(null);
}
/** Session finie : le trajet reste suivi, mais ses étapes confirmées n'iront pas au compte suivant. */
export const unprove = () => updateFollowed({ id: undefined, seen: undefined });
/** Déconnexion : rien ne doit rejoindre le compte suivant. */
export function forget() {
  follow(null);
  setRode([]);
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
