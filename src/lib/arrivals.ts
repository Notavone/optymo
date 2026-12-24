import { useEffect, useMemo, useState } from "react";
import { announcementsOf } from "../../shared/accuracy.ts";
import { norm, onReturn, type Passage, type Prediction, usePoll } from "./api.ts";

/** Un bus attendu à un arrêt : notre estimation (`ours`), l'annonce d'Optymo (`optymo`), ou les deux. */
export type Arrival = {
  key: string; ligne: string; destination: string;
  /** Heure de passage retenue (la nôtre si nous suivons ce bus), null si Optymo n'a donné qu'un texte. */
  eta: number | null;
  ours?: Prediction; optymo?: Passage;
};

const at = (s: string | null | undefined) => (s ? Date.parse(s) : Infinity);

// Associe chaque annonce Optymo à notre estimation du même bus, par ligne et destination, comme le serveur
// (`announcementsOf` : alignement dans l'ordre). Optymo omet parfois un bus en service ou le retire de sa liste avant
// son passage : nos estimations sans annonce, et les annonces sans estimation, gardent leur propre ligne.
function pair(passages: Passage[], preds: Prediction[]): Arrival[] {
  const key = (ligne: string, dest: string) => `${ligne}|${norm(dest)}`;
  const free = new Set(passages);
  const rows: Arrival[] = [];
  for (const k of new Set(preds.map((m) => key(m.ligne, m.course)))) {
    const ms = preds.filter((m) => key(m.ligne, m.course) === k);
    const os = passages.filter((o) => o.eta_at && key(o.ligne, o.destination) === k);
    announcementsOf(os.map((o) => at(o.eta_at)), ms.map((m) => at(m.eta_at)), Date.now()).forEach((e, i) => {
      const o = os.find((o) => free.has(o) && at(o.eta_at) === e);
      if (o) free.delete(o);
      const m = ms[i];
      rows.push({ key: `m${m.pupitre}|${m.course}`, ligne: m.ligne, destination: o?.destination ?? m.course, eta: at(m.eta_at), ours: m, optymo: o });
    });
  }
  for (const o of free) {
    rows.push({ key: `o${o.rank}`, ligne: o.ligne, destination: o.destination, eta: o.eta_at ? at(o.eta_at) : null, optymo: o });
  }
  return rows.sort((a, b) => (a.eta ?? Infinity) - (b.eta ?? Infinity));
}

const SILENT_MS = 5_000; // sans aucune réponse à l'ouverture
const OLD_MS = 90_000; // depuis la dernière réponse : trois relevés manqués

/**
 * `heard` : dernière réponse, 0 si aucune. `silent` : le serveur ne répond plus, même si le téléphone se croit connecté.
 * `old` : cette réponse est trop vieille pour être montrée, même le temps que la suivante arrive.
 */
export function useSilence(code: string | null, heard: number) {
  const [silent, setSilent] = useState(false);
  const [, redraw] = useState(0);
  useEffect(() => {
    setSilent(false);
    if (!code) return;
    let id: ReturnType<typeof setTimeout>;
    const wait = (ms: number) => {
      clearTimeout(id);
      const due = Date.now() + ms;
      // Très en retard : l'appli était gelée. Laisser au relevé qui repart le temps d'aboutir.
      id = setTimeout(() => (Date.now() - due > 2000 ? wait(SILENT_MS) : setSilent(true)), ms);
    };
    wait(Math.max(SILENT_MS, heard && heard + OLD_MS - Date.now()));
    const off = onReturn(() => {
      if (!heard || Date.now() - heard <= OLD_MS) return;
      redraw(Date.now()); // relit `old`
      wait(SILENT_MS);
    });
    return () => { off(); clearTimeout(id); };
  }, [code, heard]);
  return { silent, old: heard > 0 && Date.now() - heard > OLD_MS };
}

export function useArrivals(code: string | null) {
  const base = code && `/api/stops/${encodeURIComponent(code)}`;
  const optymo = usePoll<{ fetched_at: string | null; passages: Passage[] }>(base && `${base}/passages`, 30_000);
  const ours = usePoll<{ predictions: Prediction[] }>(base && `${base}/predictions`, 30_000);
  const { silent, old } = useSilence(code, Math.max(ours.at ?? 0, optymo.at ?? 0));
  const offline = silent || (optymo.error !== null && ours.error !== null);
  // Aucun bus tant que la dernière réponse est trop vieille : de vieilles prévisions passeraient pour du direct.
  const hidden = offline || old;
  const rows = useMemo(() => hidden ? [] : pair(optymo.data?.passages ?? [], ours.data?.predictions ?? []), [hidden, optymo.data, ours.data]);
  return {
    rows,
    /** Le serveur ne répond pas : `StopDetail` montre les horaires prévus gardés sur l'appareil. */
    offline,
    // Une source en panne n'empêche pas d'afficher l'autre.
    loading: old || (!optymo.data && !optymo.error) || (!ours.data && !ours.error),
    optymoDown: optymo.error !== null,
    oursDown: ours.error !== null,
    at: ours.at ?? optymo.at,
    fetchedAt: optymo.data?.fetched_at ?? null,
    reload: ours.reload,
  };
}
export type Arrivals = ReturnType<typeof useArrivals>;

export const minutesTo = (eta: number, now: number) => Math.max(0, Math.round((eta - now) / 60_000));
