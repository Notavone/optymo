import { useEffect, useSyncExternalStore } from "react";
import type { TripPoint } from "../../shared/trips.ts";
import { createListeners, store, stored, useNow } from "./api.ts";

/**
 * Le trajet que l'usager suit, sur cet appareil. `parts` : son adresse, après « trajet » (route.ts), avec de quoi le refaire.
 * `here` : où était « Ma position » au moment du choix. Ni tracé ni étapes : ils diraient où sont Maison et Travail.
 */
export type Followed = { parts: string[]; start: string; end: string; here: TripPoint | null };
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
export const unfollow = () => follow(null);

export function useFollowed(): Followed | null {
  const f = useSyncExternalStore(subscribe, () => current);
  const over = useNow() > Date.parse(f?.end ?? "") + GRACE_MS;
  useEffect(() => { if (over) unfollow(); }, [over]);
  return over ? null : f;
}

/** `parts` (après « trajet ») est l'adresse du trajet suivi, quelles que soient ses options. */
export const isFollowed = (f: Followed | null, parts: string[] | null) =>
  f !== null && parts !== null && [0, 1, 3].every((i) => f.parts[i] === parts[i]);
