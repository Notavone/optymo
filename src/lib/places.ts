import { useEffect, useState } from "react";
import { haversineDistance } from "../../shared/geoUtils.ts";
import { findPois, type Poi } from "../../shared/pois.ts";
import { inZone, PLACE_KINDS, type PlaceKind, type SavedPlaces } from "../../shared/trips.ts";
import { type BikeStation, getJson, norm, type Stop, usePoll } from "./api.ts";

/** Lieu d'un trajet. `null` au lieu des coordonnées : la position de l'appareil, demandée au moment du calcul. `kind` : lieu du compte. */
export type Place = { nom: string; at: { lat: number; lng: number } | null; kind?: PlaceKind };
export const HERE: Place = { nom: "Ma position", at: null };

/**
 * Un lieu dans l'adresse de la page : « ici », « maison », « travail », « lat,lng,nom », ou « ? » s'il reste à choisir. Jamais où sont
 * Maison et Travail : l'historique du navigateur survit à la déconnexion.
 */
export const placeKey = (p: Place | null) => !p ? "?" : p.kind ?? (p.at ? `${p.at.lat.toFixed(5)},${p.at.lng.toFixed(5)},${p.nom}` : "ici");
/** `mine` : lieux du compte (`foundSaved`). */
export function placeOf(key: string | undefined, mine: Found[]): Place | null {
  if (key === "ici") return HERE;
  if (PLACE_KINDS.some((k) => k === key)) return mine.find((x) => x.kind === key)?.place ?? null;
  const [, lat, lng, nom] = key?.match(/^(-?[\d.]+),(-?[\d.]+),(.+)$/) ?? [];
  return nom ? { nom, at: { lat: Number(lat), lng: Number(lng) } } : null;
}

export const PLACE_LABELS: Record<PlaceKind, string> = { maison: "Maison", travail: "Travail" };

export type Found = { kind: PlaceKind | "ici" | "arret" | "velo" | "lieu" | "adresse"; code: string; info: string; place: Place };
export const FOUND_HERE: Found = { kind: "ici", code: "", info: "Localisation de l'appareil", place: HERE };

/** Maison et Travail enregistrés. Dans un trajet, ils portent leur étiquette ; l'adresse choisie reste dans `info`. */
export const foundSaved = (saved: SavedPlaces): (Found & { kind: PlaceKind })[] =>
  PLACE_KINDS.flatMap((kind) => {
    const p = saved[kind];
    return p ? [{ kind, code: "", info: p.nom, place: { nom: PLACE_LABELS[kind], at: { lat: p.lat, lng: p.lng }, kind } }] : [];
  });

/** Lieux d'OpenStreetMap, demandés à la première frappe puis gardés un jour par le navigateur. */
export const usePois = (q: string) => usePoll<Poi[]>(q.trim().length > 1 ? "/api/pois" : null).data ?? [];

export const distance = (m: number) =>
  m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(1).replace(".", ",")} km`;

/** « à 350 m de l'arrêt Multiplexe » : situe un lieu et distingue ceux qui portent le même nom. */
function nearStop(at: { lat: number; lng: number }, stops: Stop[]) {
  let best = Infinity, nom = "";
  for (const s of stops) {
    const d = haversineDistance(at.lat, at.lng, s.lat, s.lng);
    if (d < best) [best, nom] = [d, s.nom];
  }
  if (!nom) return "";
  return `, à ${distance(best)} de l'arrêt ${nom}`;
}

/** Arrêts et stations dont le nom contient `q`, ceux qui commencent ainsi d'abord, puis les lieux d'OpenStreetMap. */
export function findPlaces(q: string, stops: Stop[], bikes: BikeStation[], pois: Poi[]): Found[] {
  const n = norm(q.trim());
  if (!n) return [];
  const place = ({ nom, lat, lng }: Stop | BikeStation | Poi) => ({ nom, at: { lat, lng } });
  const ours = [
    ...stops.map((s): Found => ({ kind: "arret", code: s.code, info: "Arrêt de bus", place: place(s) })),
    ...bikes.map((s): Found => ({ kind: "velo", code: s.code, info: s.available === null ? "Station vélo" : `Station vélo, ${s.available} disponibles`, place: place(s) })),
  ].filter((x) => norm(x.place.nom).includes(n))
    .sort((a, b) => Number(norm(b.place.nom).startsWith(n)) - Number(norm(a.place.nom).startsWith(n)))
    .slice(0, 8);
  return [
    ...ours,
    ...findPois(q, pois, 8).map((p): Found => ({ kind: "lieu", code: p.id, info: p.type + nearStop(p, stops), place: place(p) })),
  ];
}

type Feature = { geometry: { coordinates: [number, number] }; properties: { label: string; id: string } };
/** Adresses de la zone (service public de l'IGN), dès 3 lettres et une courte pause de frappe. null pendant la recherche. */
export function useAddresses(q: string): { found: Found[] | null; failed: boolean } {
  const text = q.trim();
  const [state, setState] = useState<{ text: string; found: Found[]; failed: boolean }>({ text: "", found: [], failed: false });
  useEffect(() => {
    if (text.length < 3) return;
    let closed = false;
    const id = setTimeout(() => {
      const url = `https://data.geopf.fr/geocodage/search?limit=15&autocomplete=1&lat=47.638&lon=6.86&q=${encodeURIComponent(text)}`;
      getJson<{ features: Feature[] }>(url, 6000).then(({ features }) => {
        const found = features.map(({ geometry: { coordinates: [lng, lat] }, properties: { label, id } }): Found =>
          ({ kind: "adresse", code: id, info: "Adresse", place: { nom: label, at: { lat, lng } } }))
          .filter((x) => inZone(x.place.at!)).slice(0, 5);
        if (!closed) setState({ text, found, failed: false });
      }).catch(() => { if (!closed) setState({ text, found: [], failed: true }); });
    }, 300);
    return () => { closed = true; clearTimeout(id); };
  }, [text]);
  if (text.length < 3) return { found: [], failed: false };
  return state.text === text ? state : { found: null, failed: false };
}
