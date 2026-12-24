import { useEffect, useState } from "react";
import { MAX_TRANSFERS, modesFor, type Trip, TRIP_MODES, type TripAnswer, type TripLeg, type TripMode } from "../../shared/trips.ts";
import { HttpError, postJson } from "./api.ts";
import { locate, locateError } from "./geolocate.ts";
import { type Place, placeKey, placeOf } from "./places.ts";
import { href } from "./route.ts";

/** `at` : heure choisie, au format d'un champ datetime-local. */
export type TripOptions = { when: "now" | "leave" | "arrive"; at: string; modes: TripMode[]; maxTransfers: number; wheelchair: boolean };
// Modes, correspondances et fauteuil choisis, gardés dans ce navigateur : un raccourci (`tripNow`) part avec eux.
const KEY = "optymo-trajet";
const readOptions = () => {
  try {
    return optionsOf(localStorage.getItem(KEY) ?? undefined);
  } catch {
    return null;
  }
};
// Les choix de l'usager, gardés d'une recherche à l'autre. Ouvrir un lien reçu n'y change rien.
let saved: TripOptions = readOptions() ?? { when: "now", at: "", modes: ["bus", "velo", "pied"], maxTransfers: 2, wheelchair: false };
// Le dernier trajet ouvert, avec ses rues. On en a besoin en chemin, quand il n'est plus proposé ou que le réseau manque.
let opened: { key: string; trip: Trip; paths: TripAnswer["paths"]; at: number } | null = null;

/** Les options dans l'adresse de la page, pour qu'un lien ou un rechargement refasse la même recherche. */
const optionsKey = ({ when, at, modes, maxTransfers, wheelchair }: TripOptions) =>
  [when, when === "now" ? "" : at, modes.join("-"), maxTransfers, ...(wheelchair ? ["fauteuil"] : [])].join("_");
function optionsOf(key: string | undefined): TripOptions | null {
  const [, when, at, modes, n, wheelchair] = key?.match(/^(now|leave|arrive)_([\dT:-]*)_([a-z-]*)_(\d)(_fauteuil)?$/) ?? [];
  if (!when || Number(n) > MAX_TRANSFERS || (when !== "now" && isNaN(Date.parse(at)))) return null;
  return { when: when as TripOptions["when"], at, modes: TRIP_MODES.filter((m) => modes.split("-").includes(m)), maxTransfers: Number(n), wheelchair: wheelchair !== undefined };
}

const leaveNow = (o: TripOptions): TripOptions => ({ ...o, when: "now", at: "" });
/** Trajet de la position actuelle vers `to`, maintenant, avec les options habituelles. */
export const tripNow = (to: Place) => href("carte", "trajet", "ici", placeKey(to), optionsKey(leaveNow(saved)));

const MIN = 60_000;
export const minutes = (s: number) => Math.max(1, Math.round(s / 60));
export const duration = ({ start, end }: { start: string; end: string }) => {
  const min = minutes((Date.parse(end) - Date.parse(start)) / 1000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
};
export const isBus = (l: TripLeg) => l.kind === "bus";

/** Valeur d'un champ datetime-local : l'heure de l'appareil, sans fuseau. */
export const localTime = (t: number) => new Date(t - new Date(t).getTimezoneOffset() * MIN).toISOString().slice(0, 16);

/** « demain », « ven. 25 déc. »… ; vide pour aujourd'hui. */
export function dayOf(iso: string) {
  const day = (t: number) => new Date(t).toDateString();
  const t = Date.parse(iso), tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (day(t) === day(Date.now())) return "";
  return day(t) === day(tomorrow.getTime()) ? "demain" : new Date(t).toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });
}

class Refused extends Error {}
const pointOf = async (p: Place) => {
  if (p.at) return p.at;
  try {
    const { coords } = await locate();
    return { lat: coords.latitude, lng: coords.longitude };
  } catch (e) {
    throw new Refused(locateError(e));
  }
};
const reason = (e: unknown) =>
  e instanceof Refused ? e.message
    : e instanceof HttpError && e.status === 400 ? "Lieu trop loin : les trajets couvrent le Territoire de Belfort et ses abords."
    : e instanceof HttpError && e.status === 503 ? "Les horaires se chargent. Réessayez dans une minute."
    : "Calcul impossible pour le moment. Vérifiez votre connexion.";

/** Trajets entre les deux lieux de l'adresse de la page (`parts`, après « trajet »), et celui qui est choisi. null : pas de recherche. */
export function useTrips(parts: string[] | null) {
  const from = parts ? placeOf(parts[0] ?? "ici") : null, to = parts ? placeOf(parts[1]) : null;
  const options = optionsOf(parts?.[2]) ?? saved, id = parts?.[3] ?? null;
  const [rev, setRev] = useState(0);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<{ key: string; answer: TripAnswer | null; at: number | null; error: string | null }>({ key: "", answer: null, at: null, error: null });
  const same = from !== null && placeKey(from) === placeKey(to);
  const ask = from && to && !same && modesFor(options.modes, options.wheelchair).length > 0;
  const key = ask ? JSON.stringify([from, to, options]) : "";
  useEffect(() => {
    if (!key) return;
    let closed = false;
    setBusy(true);
    (async () => {
      const [a, b] = [await pointOf(from!), await pointOf(to!)];
      const { when, at, modes, maxTransfers, wheelchair } = options;
      return postJson<TripAnswer>("/api/trips", {
        from: a, to: b, modes, maxTransfers, wheelchair, arriveBy: when === "arrive", at: (when === "now" ? new Date() : new Date(at)).toISOString(),
      });
    })().then(
      (answer) => { if (!closed) setState({ key, answer, at: Date.now(), error: null }); },
      // La même recherche garde ses trajets : mieux vaut les relire que rien.
      (e) => { if (!closed) setState((s) => ({ ...(s.key === key ? s : { answer: null, at: null }), key, error: reason(e) })); },
    ).finally(() => { if (!closed) setBusy(false); });
    return () => { closed = true; };
  }, [key, rev]);

  const page = (a: Place | null, b: Place | null, o = options, ...rest: string[]) => href("carte", "trajet", placeKey(a), placeKey(b), optionsKey(o), ...rest);
  // Sans nouvelle page dans l'historique : le bouton Retour ne repasse pas par chaque réglage.
  const change = (o: Partial<TripOptions>) => {
    // Seulement ce qu'il change : le reste peut venir d'un lien reçu. Des modes, celui qu'il vient d'ajouter ou d'ôter.
    const { modes } = o;
    const own = modes && TRIP_MODES.filter((m) => (modes.includes(m) === options.modes.includes(m) ? saved : { modes }).modes.includes(m));
    saved = { ...saved, ...o, ...(own && { modes: own.length ? own : modes }) };
    try { localStorage.setItem(KEY, optionsKey(leaveNow(saved))); } catch { /* stockage refusé : le temps de la visite */ }
    location.replace(page(from, to, { ...options, ...o }));
  };
  const fresh = key !== "" && state.key === key;
  const answer = fresh ? state.answer : null;
  const found = answer?.trips.find((t) => t.id === id);
  const openKey = JSON.stringify([from, to, id, options.wheelchair]);
  if (found) opened = { key: openKey, trip: found, paths: answer!.paths, at: state.at! };
  const shown = opened?.key === openKey ? opened : null;
  /** Départs suivants (1) ou précédents (-1) : juste après ceux de la liste, ou une heure de l'autre côté. */
  const shift = (way: 1 | -1) => {
    const arrive = options.when === "arrive";
    const base = options.when === "now" ? Date.now() : Date.parse(options.at);
    const times = (answer?.trips ?? []).filter((t) => t.legs.some(isBus)).map((t) => Date.parse(arrive ? t.end : t.start));
    const at = way > 0 && !arrive ? Math.max(base + 30 * MIN, ...times.map((t) => t + MIN))
      : way < 0 && arrive ? Math.min(base - 30 * MIN, ...times.map((t) => t - MIN))
      : base + way * 60 * MIN;
    change({ when: arrive ? "arrive" : "leave", at: localTime(Math.max(at, Date.now())) });
  };
  return {
    from, to, same, options, change, shift, answer, id, page,
    error: fresh ? state.error : null,
    loading: key !== "" && (busy || !fresh),
    at: fresh ? state.at : null,
    reload: () => setRev((r) => r + 1),
    trip: shown?.trip ?? null,
    paths: shown?.paths ?? [],
    /** Heure du calcul, si le trajet ouvert n'est plus dans les dernières réponses. */
    old: shown && !found ? shown.at : null,
  };
}
export type Trips = ReturnType<typeof useTrips>;

/** Ce qu'il faut savoir avant de choisir ce trajet, en quelques mots. */
export function warnings(trip: Trip): string[] {
  const out: string[] = [];
  let buses = 0;
  for (const l of trip.legs) {
    if (l.kind === "bus") {
      if (l.tight) out.push(`${buses ? "Correspondance serrée" : "Départ juste"} : ${minutes(l.margin)} min`);
      buses++;
    } else if (l.kind === "bike") {
      if (l.from.bikes.count !== null && l.from.bikes.count <= FEW) out.push("Peu de vélos");
      if (l.to.places.count !== null && l.to.places.count <= FEW) out.push("Peu de places pour le vélo");
    }
  }
  if (trip.legs.some((l) => l.unsure)) out.push("Accès en fauteuil non garanti");
  if (trip.disruptions.length) out.push(`Perturbation ligne ${[...new Set(trip.disruptions.map((d) => d.ligne))].join(", ")}`);
  return out;
}
export const FEW = 2;
