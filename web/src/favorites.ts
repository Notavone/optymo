import { useSyncExternalStore } from "react";

export type FavoriteKind = "stops" | "bikes";
type Favorites = Record<FavoriteKind, string[]>;

// Favoris gardés dans ce navigateur seulement (localStorage), par code d'arrêt et de station.
const KEY = "optymo-favorites";

const codes = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
function read(): Favorites {
  try {
    const f = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return { stops: codes(f?.stops), bikes: codes(f?.bikes) };
  } catch {
    return { stops: [], bikes: [] };
  }
}

let current = read();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

// Un autre onglet a changé les favoris.
addEventListener("storage", (e) => {
  if (e.key === KEY || e.key === null) { current = read(); notify(); }
});

export function toggleFavorite(kind: FavoriteKind, code: string) {
  const list = current[kind];
  current = { ...current, [kind]: list.includes(code) ? list.filter((c) => c !== code) : [...list, code] };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Stockage refusé (navigation privée) : les favoris durent le temps de la visite.
  }
  notify();
}

export const useFavorites = () =>
  useSyncExternalStore((cb) => { listeners.add(cb); return () => listeners.delete(cb); }, () => current);
