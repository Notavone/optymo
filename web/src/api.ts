import { useEffect, useState } from "react";

export type LatLng = { lat: number | string; lng: number | string };
export type Line = { shape_id: string; ligne: string; color: string; path: LatLng[]; stops: { code: string; nom: string }[] };
export type Stop = { code: string; nom: string; lat: number; lng: number };
export type Bus = {
  pupitre: string; ligne: string; course: string; horodate: string;
  lat: number; lng: number; icone: string; prev: { lat: number; lng: number; horodate: string } | null;
};
export type BikeStation = {
  code: string; nom: string; lat: number; lng: number;
  available: number | null; capacity: number | null; updated_at: string | null;
};
export type BikeForecast = {
  current: { available: number; capacity: number; updated_at: string } | null;
  forecasts: { minutes: number; available: number }[];
  history: { at: string; available: number }[]; // relevés des dernières 24 h
  profile: { at: string; available: number | null }[];
};
export type BikeDefect = {
  id: number; label: string; created_at: string; present: number; fixed: number; last_vote_at: string; isFixed: boolean;
};
export type Passage = { rank: number; ligne: string; destination: string; raw: string; eta_at: string | null };
export type Prediction = { pupitre: string; ligne: string; course: string; shape_id: string; eta_at: string; minutes: number; learned: number; from_optymo: boolean };
/** Place d'un bus sur un tracé : `pos` = rang d'un arrêt, ou rang - 0,5 s'il roule vers cet arrêt. */
export type Place = { shape_id: string; pos: number };
export type Next = { place: Place | null } & ({ stop: null } | {
  stop: { code: string; nom: string };
  model: { eta_at: string; from_optymo: boolean } | null;
  optymo: { eta_at: string } | null; // annonce de ce bus (alignée côté serveur), absente si Optymo ne le liste pas
});
export const nextUrl = (pupitre: string) => `/api/bus/${encodeURIComponent(pupitre)}/next`;
export type Summary = { n: number; median: number; p90: number; bias: number; within2: number; early: number } | null;
export type BacktestRow = { key: string; model: Summary; ml: Summary; baseline: Summary };
export type Backtest = {
  from: string; split: string; to: string; trainSegments: number; testArrivals: number;
  overall: BacktestRow; byBucket: BacktestRow[]; byHour: BacktestRow[]; byLigne: BacktestRow[];
} | null;
export type Group = { key: string } & NonNullable<Summary>;
export type Accuracy = { predictions: number; matched: number; overall: Summary; byBucket: Group[]; byHour: Group[]; byLigne: Group[] };
export type Stats = {
  totals: { positions: number; passages: number; arrivals: number };
  last: string | null;
  gaps: { from: string; to: string }[];
  perDay: Record<"positions" | "passages" | "arrivals", { day: string; n: number }[]>;
  ml: {
    active: boolean; trees: number; samples: number; trainedAt: string | null;
    live: { n: number; model: number; ml: number };
    validation: { at: string; beats: boolean } | null;
  };
  bikeMl: {
    active: boolean; trees: number; samples: number; trainedAt: string | null;
    live: { n: number; model: number; ml: number };
    validation: { at: string; beats: boolean; windows: BikeWindow[] } | null;
  };
  disruptions: { kind: string; label: string; lignes: string[] }[];
  lines: {
    total: number; matched: number; pending: number; at: string | null;
    fallbacks: { shape_id: string; ligne: string; reason: string }[];
  };
};
export type BikeSummary = { n: number; median: number; p90: number; bias: number; mae: number } | null;
export type BikeRowStats = { key: string; persistence: BikeSummary; model: BikeSummary; ml: BikeSummary };
export type BikeWindow = { split: string; to: string; ml: { trees: number; samples: number }; overall: BikeRowStats; byHorizon: BikeRowStats[] };

export async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

/** Réponse en erreur du serveur ; une panne de réseau reste une erreur ordinaire. */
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

/**
 * Charge `url` puis la recharge toutes les `everyMs` (0 = une seule fois) ; `reload` la recharge tout de suite.
 * Au changement d'adresse, `data` redevient null (sinon un arrêt afficherait les bus du précédent), sauf avec `keep`.
 */
export function usePoll<T>(url: string | null, everyMs = 0, keep = false) {
  const [state, setState] = useState<{ url: string | null; data: T | null; error: string | null }>({ url: null, data: null, error: null });
  const [rev, setRev] = useState(0);
  useEffect(() => {
    if (!url) return;
    let alive = true;
    const load = () =>
      getJson<T>(url).then((data) => { if (alive) setState({ url, data, error: null }); })
        .catch((e) => {
          if (alive) setState((s) => ({ url, data: s.url === url || keep ? s.data : null, error: String(e.message ?? e) }));
        });
    load();
    const id = everyMs ? setInterval(load, everyMs) : undefined;
    return () => { alive = false; clearInterval(id); };
  }, [url, everyMs, keep, rev]);
  const fresh = state.url === url || (keep && url !== null);
  return { data: fresh ? state.data : null, error: fresh ? state.error : null, reload: () => setRev((r) => r + 1) };
}

/** L'heure actuelle, rafraîchie toutes les `everyMs` : fait avancer les comptes à rebours entre deux requêtes. */
export function useNow(everyMs = 10_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}

/** Texte sans accents ni majuscules, pour comparer et chercher. */
export const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export const time = (iso: string) =>
  new Date(iso).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
