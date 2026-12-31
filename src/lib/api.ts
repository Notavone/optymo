import type { StationProblem } from "../../shared/bikes.ts";
import { useEffect, useState } from "react";
import { LIVE_RE } from "../../shared/live.ts";
import { subscribe } from "./live.ts";

export type LatLng = { lat: number | string; lng: number | string };
/** `along` : distance (m) de l'arrêt le long de `path`. */
/** `complete` : tous ses arrêts sont connus (faux : services scolaires, ou horaire officiel pas encore lu). */
export type Line = { shape_id: string; ligne: string; color: string; path: LatLng[]; stops: { code: string; nom: string; along: number }[]; complete?: boolean; vers: string };
/** `accessible` : en fauteuil, null si inconnu, absent tant que le serveur n'a pas l'horaire officiel. */
export type Stop = { code: string; nom: string; lat: number; lng: number; accessible?: boolean | null };
export type Bus = {
  pupitre: string; ligne: string; course: string; horodate: string;
  lat: number; lng: number; icone: string; prev: { lat: number; lng: number; horodate: string } | null;
  /**
   * Position estimée à l'heure de la réponse, sur le tracé affiché, et trajet prévu des 2 min qui suivent la position GPS
   * (distance en m le long du tracé, heure en ms ; un seul point : à l'arrêt). null : bus non situé ou hors de son tracé.
   */
  estimated: { lat: number; lng: number; shape_id: string; points: { along: number; at: number }[] } | null;
  /** Garé dans un dépôt, GPS allumé. */
  parked: boolean;
};
export type BikeStation = {
  code: string; nom: string; lat: number; lng: number;
  available: number | null; capacity: number | null; updated_at: string | null;
};
/** D'où vient la prévision : les vélos actuels, les habitudes, ou les habitudes corrigées par le ML. */
export type BikeServed = "now" | "model" | "ml";
export type BikeForecast = {
  current: { available: number; capacity: number; updated_at: string } | null;
  forecasts: { minutes: number; available: number }[];
  served: BikeServed;
  chance: number | null; // chances (0 à 1) qu'il reste un vélo dans une heure, null si inconnues ou sans objet
  empty_since: string | null; // dernier relevé avec un vélo, si la station est vide
  over: boolean; // on y rend encore des vélos quand plus aucune place n'est annoncée
  problems: StationProblem[]; // signalés par les usagers depuis 24 h
  history: { at: string; available: number }[]; // relevés des dernières 24 h
  profile: { at: string; available: number | null }[]; // habitude de l'heure qui commence à `at`, null avant 3 jours observés
};
export type BikeDefect = {
  id: number; label: string; created_at: string; present: number; fixed: number; last_vote_at: string; isFixed: boolean; notes: string[];
};
export type Passage = { rank: number; ligne: string; destination: string; raw: string; eta_at: string | null };
/** `confidence` : % de nos prévisions justes à 2 min près pour cette attente, null si ce n'est pas mesuré (`LiveMark`). */
export type Prediction = { pupitre: string; ligne: string; course: string; shape_id: string; eta_at: string; minutes: number; learned: number; from_optymo: boolean; confidence?: number | null; after: string | null };
/**
 * Place d'un bus sur un tracé : `pos` = rang d'un arrêt, ou rang - 0,5 s'il roule vers cet arrêt. `times` : son heure à
 * chaque arrêt du tracé, constatée aux arrêts passés, prévue aux suivants, null si inconnue. `from` : rang du premier arrêt où
 * on peut encore le signaler.
 */
export type Place = { shape_id: string; pos: number; from?: number; times: (string | null)[] };
/** `ahead` : arrêts devant la dernière position GPS du bus, dans l'ordre (`rank` : rang sur le tracé de `place`). */
export type Next = {
  place: Place | null;
  ahead: {
    rank: number;
    stop: { code: string; nom: string };
    model: { eta_at: string; from_optymo: boolean; confidence?: number | null } | null;
    optymo: { eta_at: string } | null; // annonce de ce bus (alignée côté serveur), absente si Optymo ne le liste pas
  }[];
};
export const nextUrl = (pupitre: string) => `/api/bus/${encodeURIComponent(pupitre)}/next`;
export type Summary = { n: number; median: number; p90: number; bias: number; within2: number; early: number } | null;
export type BacktestRow = { key: string; model: Summary; ml: Summary; nn: Summary; baseline: Summary };
export type Backtest = {
  from: string; split: string; to: string; trainSegments: number; testArrivals: number;
  overall: BacktestRow; byBucket: BacktestRow[]; byForecast: BacktestRow[]; byHour: BacktestRow[]; byLigne: BacktestRow[];
  optymo: Accuracy; // ses annonces sur la même période de test
} | null;
export type Group = { key: string } & NonNullable<Summary>;
export type Accuracy = { predictions: number; matched: number; overall: Summary; byBucket: Group[]; byForecast: Group[]; byHour: Group[]; byLigne: Group[] };
/** Passages en avance, à l'heure et en retard sur l'horaire officiel, par ligne ou heure de Paris. */
export type Punctuality = { key: string; early: number; ok: number; late: number };
export type Stats = {
  totals: { positions: number; passages: number; arrivals: number };
  last: string | null;
  gaps: { from: string; to: string }[];
  perDay: Record<"positions" | "passages" | "arrivals", { day: string; n: number }[]>;
  punctuality: { byLigne: Punctuality[]; byHour: Punctuality[] };
  bikes: { key: string; n: number; empty: number; full: number; max: number; capacity: number; spells: number; spell: number | null }[]; // relevés par station ; fois vide, et durée médiane (min)
  bikesTaken: Record<"byHour" | "byStation", { key: string; n: number }[]>;
  ml: {
    active: boolean; trees: number; samples: number; trainedAt: string | null;
    live: { n: number; model: number; ml: number };
    validation: { at: string; beats: boolean } | null;
  };
  bikeMl: {
    active: boolean; served: BikeServed; trees: number; samples: number; trainedAt: string | null;
    live: { n: number; now: number; model: number; ml: number };
    validation: { at: string; beats: boolean; serve: BikeServed; windows: BikeWindow[] } | null;
  };
  disruptions: { kind: string; label: string; lignes: string[] }[];
  lines: {
    total: number; matched: number; pending: number; at: string | null;
    fallbacks: { shape_id: string; ligne: string; reason: string }[];
  };
};
type NetworkState = "marche" | "arret" | "panne" | null;
/** `/api/service` : `arret` = aucun bus reçu ni prévu (la nuit), `panne` = aucun reçu alors que l'horaire en prévoit. */
export type Service = { urb: NetworkState; sub: NetworkState };
/** Perturbation confirmée en cours ; `link` : l'info sur le site d'Optymo, null pour une détection à nous. */
export type LineAlert = { lignes: string[]; title: string; body: string; link: string | null };
export type BikeSummary = { n: number; median: number; p90: number; bias: number; mae: number; within1: number } | null;
export type BikeRowStats = { key: string; persistence: BikeSummary; model: BikeSummary; ml: BikeSummary };
export type BikeWindow = { split: string; to: string; ml: { trees: number; samples: number }; overall: BikeRowStats; byHorizon: BikeRowStats[] };

export async function getJson<T>(url: string, timeoutMs = 30_000): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

/** Réponse en erreur du serveur ; une panne de réseau reste une erreur ordinaire. */
/** Abonnés d'un état gardé hors de React, pour `useSyncExternalStore`. */
export function createListeners() {
  const listeners = new Set<() => void>();
  return {
    notify: () => listeners.forEach((l) => l()),
    subscribe: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, url: string) {
    super(`${status} ${url}`);
    this.status = status;
  }
}

export async function postJson<T>(url: string, body: unknown, method: "POST" | "DELETE" = "POST"): Promise<T> {
  const res = await fetch(url, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new HttpError(res.status, url);
  return res.json();
}

/** Ce que l'appareil garde d'une visite à l'autre ; null s'il n'a rien, ou si le stockage est refusé. */
export function stored<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}
export function store(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Stockage refusé ou plein : l'ancienne valeur reste, et la nouvelle dure le temps de la visite.
  }
}

/** Appelle `f` au retour sur l'appli (iOS gèle les minuteries d'une PWA en arrière-plan) ou du réseau. Rend de quoi arrêter. */
export function onReturn(f: () => void) {
  const check = () => { if (!document.hidden) f(); };
  document.addEventListener("visibilitychange", check);
  addEventListener("focus", check);
  addEventListener("online", check);
  return () => {
    document.removeEventListener("visibilitychange", check);
    removeEventListener("focus", check);
    removeEventListener("online", check);
  };
}

const LIVE_MS = 40_000; // le serveur envoie toutes les 30 s

/**
 * Charge `url` puis la recharge toutes les `everyMs` (0 = une seule fois) ; `reload` la recharge tout de suite.
 * Au retour sur l'appli, recharge aussi des données périmées ou en erreur. `at` : heure du dernier chargement réussi.
 * Au changement d'adresse, `data` redevient null (sinon un arrêt afficherait les bus du précédent), sauf avec `keep`.
 * Une route de `LIVE_RE` arrive par le flux (`live.ts`) : elle n'est redemandée que s'il se tait.
 */
export function usePoll<T>(url: string | null, everyMs = 0, keep = false) {
  const [state, setState] = useState<{ url: string | null; data: T | null; at: number | null; error: string | null }>({ url: null, data: null, at: null, error: null });
  const [rev, setRev] = useState(0);
  useEffect(() => {
    if (!url) return;
    let latest = 0; // seule la dernière requête compte : une ancienne, coupée par la mise en veille, échoue après coup
    let started = 0; // 0 = à recharger dès le retour
    let loaded = false, heard = 0; // `heard` : dernier message du flux
    const fail = (e: unknown) => {
      started = 0;
      setState((s) => ({ url, ...(s.url === url || keep ? { data: s.data, at: s.at } : { data: null, at: null }), error: String((e as Error).message ?? e) }));
    };
    const show = (data: T) => { loaded = true; setState({ url, data, at: Date.now(), error: null }); };
    const load = () => {
      const n = ++latest;
      started = Date.now();
      // Délai un peu plus court que la période : sinon la requête suivante masquerait l'échec. Période d'une heure : délai ordinaire.
      getJson<T>(url, everyMs && everyMs < 3600_000 ? everyMs - 2000 : undefined).then((data) => { if (n === latest) show(data); })
        .catch((e) => { if (n === latest) fail(e); });
    };
    load();
    const off = onReturn(() => { if (!started || (everyMs && Date.now() - started >= everyMs)) load(); });
    const id = everyMs ? setInterval(() => { if (Date.now() - heard > LIVE_MS) load(); }, everyMs) : undefined;
    const leave = everyMs && LIVE_RE.test(url) ? subscribe(url, ({ status, data }) => {
      if (status !== 200) return fail(new Error(`${status} ${url}`));
      if (data === undefined && !loaded) return; // rien de neuf, mais notre premier chargement a échoué ou n'est pas fini
      heard = started = Date.now();
      if (data === undefined) return setState((s) => ({ ...s, at: heard, error: null }));
      latest++; // une requête partie avant ne doit pas la remplacer
      show(data as T);
    }) : undefined;
    return () => { latest = -1; off(); clearInterval(id); leave?.(); };
  }, [url, everyMs, keep, rev]);
  const fresh = state.url === url || (keep && url !== null);
  return { data: fresh ? state.data : null, at: fresh ? state.at : null, error: fresh ? state.error : null, reload: () => setRev((r) => r + 1) };
}

/** Redemande toutes les 35 s tant que `wait` : plus que le délai d'une requête, pour ne pas couper une réponse lente. */
export function useRetry(wait: boolean, reload: () => void) {
  useEffect(() => {
    if (!wait) return;
    const id = setInterval(reload, 35_000);
    return () => clearInterval(id);
  }, [wait]);
}

/** Arrêts, gardés sur l'appareil ; redemandés tant que le serveur ne répond pas ou, tout juste démarré, n'a pas leur accès en fauteuil. */
export function useStops() {
  const { data, error, reload } = usePoll<Stop[]>("/api/stops");
  const [kept] = useState(() => stored<Stop[]>("optymo-arrets"));
  useRetry(error !== null || (data?.[0] !== undefined && data[0].accessible === undefined), reload);
  useEffect(() => { if (data) store("optymo-arrets", data); }, [data]);
  return { data: data ?? kept, error: kept ? null : error };
}

/** L'heure actuelle, rafraîchie toutes les `everyMs` : fait avancer les comptes à rebours entre deux requêtes. */
export function useNow(everyMs = 10_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const id = setInterval(tick, everyMs);
    const off = onReturn(tick);
    return () => { off(); clearInterval(id); };
  }, [everyMs]);
  return now;
}

/** Texte sans accents ni majuscules, pour comparer et chercher. */
export { norm } from "../../shared/pois.ts";

export const time = (iso: string) =>
  new Date(iso).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
