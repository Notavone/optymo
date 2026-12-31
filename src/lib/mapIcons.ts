import L from "leaflet";
import { freeDocks } from "../../shared/bikes.ts";
import type { BikeStation, Bus, Stop } from "./api.ts";
import { bikeLevel, inkOn } from "../components/ui.tsx";

const LEVEL_COLOR = { unknown: "#8592a6", empty: "var(--color-vide)", low: "var(--color-peu)", ok: "var(--color-bien)" };

// Cap en degrés de la position précédente vers l'actuelle (null si immobile).
function bearing(b: Bus) {
  if (!b.prev || (b.prev.lat === b.lat && b.prev.lng === b.lng)) return null;
  const r = Math.PI / 180;
  const y = Math.sin((b.lng - b.prev.lng) * r) * Math.cos(b.lat * r);
  const x = Math.cos(b.prev.lat * r) * Math.sin(b.lat * r) -
    Math.sin(b.prev.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - b.prev.lng) * r);
  return Math.atan2(y, x) / r;
}

// Le texte vient des flux Optymo et finit en HTML.
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** "suivi" (mis en avant), "efface" (en retrait) ou "". */
export type BusState = "" | "suivi" | "efface";
export function busIcon(b: Bus, color: string, state: BusState) {
  const deg = bearing(b);
  const arrow = deg === null ? "" : `<i style="transform: rotate(${deg}deg)"></i>`;
  return L.divIcon({
    className: "",
    html: `<div class="m-bus ${state}" style="--c:${color};--ink:${inkOn(color)}">${arrow}<span>${esc(b.ligne)}</span></div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

/** Couleur et nombre d'une station : ses vélos, ou ses places annoncées (`returning`), jamais en rouge : certaines en acceptent plus. */
const bikeMark = (s: BikeStation, returning: boolean) =>
  returning
    ? `style="--c:${freeDocks(s) ? "var(--color-azur-600)" : LEVEL_COLOR.unknown}">${freeDocks(s) ?? "?"}`
    : `style="--c:${LEVEL_COLOR[bikeLevel(s)]}">${s.available ?? "?"}`;

export function bikeIcon(s: BikeStation, classes: string, returning = false) {
  return L.divIcon({
    className: "",
    html: `<div class="m-velo ${classes}" ${bikeMark(s, returning)}</div>`,
    iconSize: [26, 24],
    iconAnchor: [13, 12],
  });
}

/** Station à côté d'un arrêt : le cartouche s'allonge autour du rond de l'arrêt, dessiné par-dessus par la carte. */
export function joinedBikeIcon(s: BikeStation, classes: string, returning = false) {
  return L.divIcon({
    className: "",
    html: `<div class="m-velo joint ${classes}" ${bikeMark(s, returning)}</div>`,
    iconSize: [46, 24],
    iconAnchor: [13, 11], // centre du rond
  });
}

const NEAR_M = 65; // au-delà (86 m et plus), la station n'est plus « à l'arrêt »
const meters = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) =>
  Math.hypot(a.lat - b.lat, (a.lng - b.lng) * Math.cos(a.lat * Math.PI / 180)) * 111_195;

/** Arrêt à côté de chaque station vélo (code de station -> arrêt et distance en m) ; une seule station par arrêt, la plus proche. */
export function stopsByStation(stops: Stop[], bikes: BikeStation[]) {
  const pairs = bikes.flatMap((b) => stops.map((stop) => ({ code: b.code, stop, m: meters(b, stop) })))
    .filter((p) => p.m <= NEAR_M).sort((a, b) => a.m - b.m);
  const out = new Map<string, { stop: Stop; m: number }>();
  const taken = new Set<string>();
  for (const { code, stop, m } of pairs) {
    if (out.has(code) || taken.has(stop.code)) continue;
    out.set(code, { stop, m });
    taken.add(stop.code);
  }
  return out;
}

/** Trop près à ce zoom (< 40 px) pour deux repères distincts : à zoom fort, chacun retrouve sa vraie place. */
export const tooClose = (m: number, lat: number, zoom: number) =>
  m * 2 ** zoom / (156_543 * Math.cos(lat * Math.PI / 180)) < 40;
