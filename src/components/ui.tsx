import type { ReactNode } from "react";
import { freeDocks } from "../../shared/bikes.ts";
import { type BikeStation, useNow } from "../lib/api.ts";
import { type FavoriteKind, toggleFavorite, useFavorites } from "../lib/favorites.ts";
import { distance } from "../lib/places.ts";

export const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/* Classes partagées. */
export const card = "rounded-lg bg-surface p-4 sm:p-5";
export const primary =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-azur-600 px-4 font-semibold text-white hover:bg-azur-survol disabled:opacity-50 disabled:hover:bg-azur-600";
export const secondary =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-trait bg-surface px-4 font-semibold text-azur-700 hover:border-azur-600 hover:bg-azur-50 disabled:opacity-50";
export const textLink = "font-semibold text-azur-700 underline decoration-azur-200 underline-offset-4 hover:decoration-azur-600";

const PATHS = {
  carte: "M9 4 3 6.5v13L9 17l6 3 6-2.5v-13L15 7 9 4Zm0 0v13m6-10v13",
  arrets: "M6 3h12v9H6zM12 12v9M9 21h6M9 7.5h6",
  bus: "M5 17V6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v11H5Zm0-6h14M8 17v2.5M16 17v2.5M8.5 14h.01M15.5 14h.01",
  velos: "M6 18.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm12 0a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM6 15l4-7h5l3 7M9 5h2.5L15 15h-3L9.5 9",
  donnees: "M4 20h16M7 20v-7m5 7V5m5 15v-10",
  compte: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-7.5 8.5a7.5 7.5 0 0 1 15 0",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm5-2 4.5 4.5",
  close: "M6 6l12 12M18 6 6 18",
  back: "M15 5l-7 7 7 7",
  recentrer: "M12 18a6 6 0 1 0 0-12 6 6 0 0 0 0 12Zm0-16v4m0 12v4M2 12h4m12 0h4",
  position: "M20.5 3.5 3.5 10.5l7 3 3 7 7-17Z",
  check: "M5 12.5 10 17.5 19.5 7",
  itineraire: "M6 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM18 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM8 17h6.5a3 3 0 0 0 0-6h-5a3 3 0 0 1 0-6H16",
  pied: "M13 3.5h.01M10.5 21l1.5-5.5-2.5-2.5 1-5.5L7.5 9v3m3-4.5 2 .5 1.5 3 3 1M12 15.5l2.5 2 .5 3.5",
  fauteuil: "M10 4h.01M10 7.5v6h5l2.5 5H20M10 10h4M7 12a5 5 0 1 0 6.5 6.5",
  lieu: "M12 21s6.5-6 6.5-11a6.5 6.5 0 0 0-13 0c0 5 6.5 11 6.5 11Zm0-8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z",
  maison: "M3.5 11.5 12 4l8.5 7.5M6 9.5V20h12V9.5M10 20v-5.5h4V20",
  travail: "M3.5 8h17v11.5h-17zM9 8V4.5h6V8M3.5 13h17",
  echanger: "M7 4v15m0 0-3-3m3 3 3-3M17 20V5m0 0-3 3m3-3 3 3",
  actualiser: "M20 11a8 8 0 0 0-14.5-3.5L4 9m0-5v5h5M4 13a8 8 0 0 0 14.5 3.5L20 15m0 5v-5h-5",
  partager: "M12 15V3.5m0 0L8 7.5m4-4 4 4M7 11H5v9.5h14V11h-2",
  attention: "M12 4 2.5 20h19L12 4Zm0 6v4.5m0 2.5h.01",
  cloche: "M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15l1.5-2ZM10 21h4",
  scanner: "M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M8.5 8.5h7v7h-7z",
  lampe: "M13 2.5 5 13.5h6l-1 8 8-11h-6l1-8Z",
} as const;

export function Icon({ name, className = "size-5" }: { name: keyof typeof PATHS; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`shrink-0 ${className}`} fill="none" stroke="currentColor" strokeWidth={2}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** Blanc ou encre, selon la couleur de la ligne : certaines (24, 26, 30…) sont trop claires pour du blanc. */
export const inkOn = (hex: string) => (1.05 / (luminance(hex) + 0.05) >= 3 ? "#ffffff" : "#15233b");

/** Couleur de ligne trop sombre pour le thème sombre (la 4) : lui ajouter le liseré `--color-lisere`, transparent en thème clair. */
export const isDark = (hex: string) => luminance(hex) < 0.15;

export type Colors = Record<string, string>;
export const lineColor = (colors: Colors, ligne: string) => colors[ligne] ?? "#6b7890";

export function LineBadge({ ligne, colors, className = "size-9 text-lg" }: { ligne: string; colors: Colors; className?: string }) {
  const c = lineColor(colors, ligne);
  return (
    <span className={`inline-grid shrink-0 place-items-center rounded-full font-display leading-none font-bold ${className}`}
      style={{ background: c, color: inkOn(c) }}>
      <span className="sr-only">Ligne </span>{ligne}
    </span>
  );
}

/**
 * Ondes à côté d'une heure que nous prévoyons d'après le GPS du bus, avec son score de confiance s'il est connu. Jamais à côté
 * d'un horaire théorique ni d'une annonce d'Optymo seule.
 */
export function LiveMark({ confidence, className = "" }: { confidence?: number | null; className?: string }) {
  const label = confidence == null ? "Prévision en temps réel" : `Prévision en temps réel, juste à 2 min près dans ${confidence} % des cas`;
  return (
    <span title={label} className={`inline-flex items-center gap-1 align-middle text-sm leading-none font-semibold whitespace-nowrap text-bien tabular-nums ${className}`}>
      <svg viewBox="0 0 16 16" className="ondes size-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" aria-hidden="true">
        <circle cx={3.2} cy={12.8} r={2} fill="currentColor" stroke="none" />
        <path d="M3.2 7.3a5.5 5.5 0 0 1 5.5 5.5" />
        <path d="M3.2 2.3a10.5 10.5 0 0 1 10.5 10.5" />
      </svg>
      {confidence != null && <span aria-hidden="true">{confidence} %</span>}
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** Âge des données affichées, à la seconde : repart de 0 à chaque chargement réussi. */
export function Updated({ at, className = "" }: { at: number | null; className?: string }) {
  const now = useNow(1000);
  if (at === null) return null;
  const s = Math.max(0, Math.floor((now - at) / 1000));
  return (
    <p className={`text-sm text-ardoise tabular-nums ${className}`}>
      Actualisé il y a {s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h`}
    </p>
  );
}

export function FavoriteButton({ kind, code, name }: { kind: FavoriteKind; code: string; name: string }) {
  const on = useFavorites()[kind].includes(code);
  const label = on ? `Retirer ${name} des favoris` : `Ajouter ${name} aux favoris`;
  return (
    <button type="button" aria-pressed={on} aria-label={label} title={label} onClick={() => toggleFavorite(kind, code)}
      className="grid size-11 shrink-0 place-items-center rounded-md hover:bg-azur-50">
      <Star on={on} />
    </button>
  );
}

export function Star({ on, className = "size-6" }: { on: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" strokeWidth={1.8} strokeLinejoin="round"
      className={`shrink-0 ${on ? "fill-or stroke-[#b98200]" : "fill-none stroke-ardoise"} ${className}`}>
      <path d="m12 3 2.7 5.8 6.3.8-4.6 4.4 1.2 6.3L12 17.2l-5.6 3.1 1.2-6.3L3 9.6l6.3-.8L12 3Z" />
    </svg>
  );
}

export function SearchField({ value, onChange, label, placeholder, onEnter }: {
  value: string; onChange: (v: string) => void; label: string; placeholder: string; onEnter?: () => void;
}) {
  return (
    <div className="relative">
      <Icon name="search" className="pointer-events-none absolute top-3 left-3 size-5 text-ardoise" />
      <input type="search" value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} placeholder={placeholder}
        autoComplete="off"
        onKeyDown={(e) => { if (e.key === "Enter") onEnter?.(); if (e.key === "Escape") onChange(""); }}
        className="h-11 w-full rounded-md border border-trait bg-surface pr-3 pl-10 placeholder:text-ardoise" />
    </div>
  );
}

/** Rouge à 0, orange s'il en reste peu (≤ 2 ou ≤ 20 %), vert sinon. */
export const bikeLevel = ({ available: a, capacity }: Pick<BikeStation, "available" | "capacity">) =>
  a === null ? "unknown" : a === 0 ? "empty" : a <= 2 || a <= 0.2 * (capacity ?? 0) ? "low" : "ok";

/** Le service vélos d'Optymo. */
export const OPTYMO_TEL = { href: "tel:+33974990266", text: "09 74 99 02 66" };

/** « 5 vélos », « 1 vélo ». */
export const bikesText = (n: number) => `${n} vélo${n > 1 ? "s" : ""}`;
/** « 3 places annoncées » pour rendre un vélo. */
export function docksText(s: Pick<BikeStation, "available" | "capacity">) {
  const n = freeDocks(s);
  return n === null ? "Pas de relevé récent" : n ? `${n} place${n > 1 ? "s" : ""} annoncée${n > 1 ? "s" : ""}` : "Plus de place annoncée";
}

/** Lien vers un arrêt ou une station proche, à `m` mètres. */
export function Neighbour({ icon, to, name, m, info }: { icon: "velos" | "arrets"; to: string; name: string; m: number; info?: string }) {
  return (
    <a href={to} className="flex min-h-11 items-center gap-3 rounded-md bg-brume px-3 py-2 hover:bg-azur-50">
      <Icon name={icon} className="size-5 text-ardoise" />
      <span className="min-w-0 flex-1">
        <span className="block leading-tight font-semibold">{name}</span>
        <span className="text-sm text-ardoise">à {distance(m)}{m > 100 && " à vol d'oiseau"}</span>
      </span>
      {info && <b className="font-display text-lg font-bold">{info}</b>}
    </a>
  );
}

/** Page à deux volets : la liste à gauche, le détail à droite. Sur téléphone, l'un ou l'autre. */
export function TwoPanes({ list, detail, open }: { list: ReactNode; detail: ReactNode; open: boolean }) {
  return (
    <div className="mx-auto grid max-w-6xl gap-6 p-4 lg:grid-cols-[20rem_1fr] lg:py-6">
      <div className={open ? "hidden lg:block" : ""}>{list}</div>
      <div className={open ? "min-w-0" : "hidden min-w-0 lg:block"}>{detail}</div>
    </div>
  );
}
