import L from "leaflet";
import type { BikeStation, Bus } from "./api.ts";
import { bikeLevel, inkOn } from "./ui.tsx";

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

/** `state` : "suivi" (mis en avant), "efface" (en retrait) ou "" . */
export function busIcon(b: Bus, color: string, state: "" | "suivi" | "efface" = "") {
  const deg = bearing(b);
  const arrow = deg === null ? "" : `<i style="transform: rotate(${deg}deg)"></i>`;
  return L.divIcon({
    className: "",
    html: `<div class="m-bus ${state}" style="--c:${color};--ink:${inkOn(color)}">${arrow}<span>${esc(b.ligne)}</span></div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

export function bikeIcon(s: BikeStation, classes: string) {
  return L.divIcon({
    className: "",
    html: `<div class="m-velo ${classes}" style="--c:${LEVEL_COLOR[bikeLevel(s)]}">${s.available ?? "?"}</div>`,
    iconSize: [26, 24],
    iconAnchor: [13, 12],
  });
}
