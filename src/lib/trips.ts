import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { type BusLeg, MAX_TRANSFERS, modesFor, type Repeat, type Trip, TRIP_MODES, type TripAnswer, type TripLeg, type TripMode, type TripPoint } from "../../shared/trips.ts";
import { HttpError, onReturn, postJson, time } from "./api.ts";
import { useSavedPlaces } from "./favorites.ts";
import { follow, isFollowed, unfollow, updateFollowed, useFollowed } from "./followed.ts";
import { locate, locateError } from "./geolocate.ts";
import { native, postHidden } from "./native.ts";
import { useProof } from "./proof.ts";
import { foundSaved, type Place, placeKey, placeOf } from "./places.ts";
import { go, href } from "./route.ts";
import { guide, remind, useTracked } from "./tracking.ts";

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
// Les trajets ouverts pendant la visite, avec leurs rues, par `openKey`. On en a besoin en chemin, quand l'un n'est plus proposé ou que le réseau manque.
// `ends` : les deux points de la recherche, « Ma position » comprise.
const opened = new Map<string, { trip: Trip; paths: TripAnswer["paths"]; at: number; ends: End[] }>();
/** Point de la recherche ; `accuracy` : précision (m) de « Ma position ». */
type End = TripPoint & { accuracy?: number };

/** Trajet à répéter, choisi sur la carte et complété dans la page Compte. En mémoire : ces lieux ne vont pas dans l'adresse. */
export type RepeatDraft = Omit<Repeat, "from" | "to"> & { ends: { place: Place; at: End }[] };
let draft: RepeatDraft | null = null;
export const repeatDraft = () => draft;
export const forgetDraft = () => { draft = null; };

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
export const lasting = (s: number) => {
  const min = minutes(s);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
};
export const duration = ({ start, end }: { start: string; end: string }) => lasting((Date.parse(end) - Date.parse(start)) / 1000);
export const isBus = (l: TripLeg) => l.kind === "bus";
/** Ondes du temps réel : bus suivi, montée dans 45 min au plus, comme à un arrêt. Sa course suivante peut partir des heures après. */
export const isLive = (l: BusLeg) => l.pupitre !== null && Date.parse(l.start) - Date.now() <= 45 * MIN;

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

/** Lieu qui dit où se trouve, habite ou travaille l'usager, à annoncer avant un partage. null : il peut garder son nom dans un lien. */
const personal = (p: Place) => !p.at ? "de votre position" : p.kind ? `de votre lieu « ${p.nom} »` : null;
const ENDS = ["Point de départ", "Point d'arrivée"];

/** Une phrase pour accompagner le lien d'un trajet. `to` : l'arrivée, si on peut la nommer. */
function shareText({ start, end, legs }: Trip, to: string | null) {
  const day = new Date(start).toDateString() === new Date().toDateString() ? ""
    : ` ${new Date(start).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })}`;
  const bus = legs.find((l) => l.kind === "bus");
  return `Trajet${to ? ` vers ${to}` : ""}${day} : départ ${time(start)}, arrivée ${time(end)}.`
    + (bus ? ` Ligne ${bus.ligne} vers ${bus.course} à ${time(bus.start)}, arrêt ${bus.stops[0].nom}.` : "");
}

class Refused extends Error {}
const REFRESH_MS = native ? 30_000 : 60_000; // trajet suivi ; l'application montre chaque relevé des bus, toutes les 30 s
/**
 * Écran éteint depuis quelques minutes, Android gèle la page : seuls les appels du téléphone y tournent encore (positions, réponses de
 * `postHidden`), pas les rendus que React remet à plus tard.
 */
const render = (change: () => void) => document.hidden && native ? flushSync(change) : change();
/** `here` : « Ma position » du trajet suivi. L'usager a bougé depuis, son trajet part toujours de là. */
const pointOf = async (p: Place, here: TripPoint | null): Promise<End> => {
  if (p.at ?? here) return (p.at ?? here)!;
  try {
    const { coords } = await locate();
    return { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy };
  } catch (e) {
    throw new Refused(locateError(e));
  }
};
const reason = (e: unknown) =>
  e instanceof Refused ? e.message
    : e instanceof HttpError && e.status === 400 ? "Lieu trop loin : les trajets couvrent le Territoire de Belfort et ses abords."
    : e instanceof HttpError && e.status === 503 ? "Les horaires se chargent. Réessayez dans une minute."
    : e instanceof HttpError && e.status === 429 ? "Trop de recherches en même temps. Réessayez dans un instant."
    : "Calcul impossible pour le moment. Vérifiez votre connexion.";

/** Trajets entre les deux lieux de l'adresse de la page (`parts`, après « trajet »), et celui qui est choisi. null : pas de recherche. */
export function useTrips(parts: string[] | null) {
  const mine = foundSaved(useSavedPlaces());
  const from = parts ? placeOf(parts[0] ?? "ici", mine) : null, to = parts ? placeOf(parts[1], mine) : null;
  // `keep` : dans un lien partagé, de quoi refaire ce trajet même s'il a commencé ou n'est plus proposé (`Trip.key`).
  // Sans l'heure choisie pour une recherche précédente, si elle est passée. Une fois par adresse : sinon la liste à l'écran changerait à cette heure-là.
  const options = useMemo(() => optionsOf(parts?.[2]) ?? (saved.when !== "now" && Date.parse(saved.at) < Date.now() ? leaveNow(saved) : saved), [parts?.join("/")]);
  const id = parts?.[3] ?? null;
  const keep = id && parts?.[4] ? { id, key: parts[4] } : undefined;
  const followed = useFollowed(), following = isFollowed(followed, parts);
  const asked = useRef(0);
  const [rev, setRev] = useState(0);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<{ key: string; answer: TripAnswer | null; ends: End[]; at: number | null; error: string | null }>({ key: "", answer: null, ends: [], at: null, error: null });
  const same = from !== null && placeKey(from) === placeKey(to);
  const ask = from && to && !same && modesFor(options.modes, options.wheelchair).length > 0;
  const key = ask ? JSON.stringify([from, to, options, keep]) : "";
  useEffect(() => {
    if (!key) return;
    let closed = false;
    asked.current = Date.now();
    setBusy(true);
    (async () => {
      const here = following ? followed!.here : null;
      const ends = [await pointOf(from!, here), await pointOf(to!, here)];
      const { when, at, modes, maxTransfers, wheelchair } = options;
      const answer = await (document.hidden && native?.http ? postHidden : postJson)<TripAnswer>("/api/trips", {
        from: ends[0], to: ends[1], keep, modes, maxTransfers, wheelchair, arriveBy: when === "arrive", at: (when === "now" ? new Date() : new Date(at)).toISOString(),
      });
      return { answer, ends };
    })().then(
      (found) => { if (!closed) render(() => setState({ key, ...found, at: Date.now(), error: null })); },
      // La même recherche garde ses trajets : mieux vaut les relire que rien.
      (e) => { if (!closed) setState((s) => ({ ...(s.key === key ? s : { answer: null, ends: [], at: null }), key, error: reason(e) })); },
    ).finally(() => { if (!closed) setBusy(false); });
    return () => { closed = true; };
  }, [key, rev]);
  // Le trajet suivi garde des heures à jour, sans toucher « Actualiser ».
  useEffect(() => {
    if (!following || !key) return;
    const tick = () => { if (!document.hidden && Date.now() - asked.current >= REFRESH_MS) setRev((r) => r + 1); };
    const id = setInterval(tick, 10_000), off = onReturn(tick);
    return () => { clearInterval(id); off(); };
  }, [following, key]);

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
  if (found) opened.set(openKey, { trip: found, paths: answer!.paths, at: state.at!, ends: state.ends });
  const shown = opened.get(openKey) ?? null;
  useEffect(() => {
    if (following && found && (found.start !== followed!.start || found.end !== followed!.end)) updateFollowed({ start: found.start, end: found.end });
  }, [following, found]);
  const proof = useProof(following ? followed : null, shown);
  // Dans l'application, chaque position du trajet suivi remplace les minuteries, que le téléphone freine écran éteint.
  useTracked((coords) => {
    if (!following) return;
    if (key && Date.now() - asked.current >= REFRESH_MS) render(() => setRev((r) => r + 1));
    if (!shown) return;
    guide(shown.trip, shown.paths, shown.at, coords);
    remind(shown.trip);
  });
  useEffect(() => { if (following && shown) guide(shown.trip, shown.paths, shown.at, null); }, [following, !shown]);
  useEffect(() => { if (following && shown) remind(shown.trip); }, [following, shown?.trip]);
  /** Les options du trajet ouvert, à heure fixe : son adresse le retrouve plus tard. */
  const fixed = (): TripOptions => options.when === "now" ? { ...options, when: "leave", at: localTime(shown!.at) } : options;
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
  /** Lien vers le trajet ouvert, le même pour tous : lieux et heure de recherche fixes. `personal` : ce qu'il révèle de l'usager. */
  const share = () => {
    const { trip, ends } = shown!, places = [from!, to!];
    const [a, b] = places.map((p, i): Place => ({ nom: personal(p) ? ENDS[i] : p.nom, at: ends[i] }));
    return {
      url: new URL(page(a, b, fixed(), trip.id, trip.key), location.origin + location.pathname).href,
      text: shareText(trip, b.nom === ENDS[1] ? null : b.nom),
      personal: places.flatMap((p) => personal(p) ?? []),
    };
  };
  /** Suit le trajet ouvert, à la place du précédent. */
  const start = () => {
    const { trip, ends } = shown!, i = [from!, to!].findIndex((p) => !p.at);
    const keys = [placeKey(from), placeKey(to), optionsKey(fixed()), trip.id, trip.key];
    const proofId = crypto.randomUUID?.(); // absent hors HTTPS, comme la position
    proof.ask(proofId); // dans le clic : la demande de position s'explique par lui
    unfollow(); // le précédent donne ses étapes confirmées au Lignodex
    follow({ parts: keys, start: trip.start, end: trip.end, id: proofId, here: i < 0 ? null : { lat: ends[i].lat, lng: ends[i].lng } });
    location.replace(href("carte", "trajet", ...keys));
  };
  /** Ouvre la page Compte pour répéter le trajet ouvert, avec ses modes, ou la recherche. */
  const repeat = () => {
    const { trip, ends } = shown ?? { trip: null, ends: state.ends };
    const { when, maxTransfers, wheelchair } = options, arriveBy = when === "arrive";
    const at = arriveBy ? options.at : trip ? localTime(Date.parse(trip.start)) : when === "leave" ? options.at : localTime(Date.now());
    const day = new Date(at).getDay() || 7;
    const used = trip && TRIP_MODES.filter((m) => trip.legs.some((l) => l.kind === { bus: "bus", velo: "bike", monvelo: "own", pied: "" }[m]));
    draft = {
      ends: [from!, to!].map((place, i) => ({ place, at: ends[i] })),
      days: day > 5 ? [day] : [1, 2, 3, 4, 5], time: at.slice(11, 16), arriveBy,
      modes: used ? used.length ? used : ["pied"] : options.modes, maxTransfers, wheelchair,
    };
    go("compte", "trajets");
  };
  return {
    from, to, same, options, change, shift, answer, id, page, repeat,
    error: fresh ? state.error : null,
    loading: key !== "" && (busy || !fresh),
    at: fresh ? state.at : null,
    reload: () => setRev((r) => r + 1),
    trip: shown?.trip ?? null,
    paths: shown?.paths ?? [],
    share: shown && share(),
    following, follow: start, unfollow, proof,
    /** Ouvert par un lien partagé. */
    shared: keep !== undefined,
    /** Heure du calcul, si le trajet ouvert n'est plus dans les dernières réponses. */
    old: shown && !found ? shown.at : null,
  };
}
export type Trips = ReturnType<typeof useTrips>;

/** Attente trop courte avant un bus. Moins d'une minute : seulement un trajet partagé, que la recherche ne proposerait plus. */
export const tightness = ({ margin }: BusLeg, first: boolean) =>
  margin < 60 ? "Correspondance impossible à ces heures" : `${first ? "Départ juste" : "Correspondance serrée"} : ${minutes(margin)} min`;

/** Ce qu'il faut savoir avant de choisir ce trajet, en quelques mots. */
export function warnings(trip: Trip): string[] {
  const out: string[] = [];
  let buses = 0;
  for (const l of trip.legs) {
    if (l.kind === "bus") {
      if (l.tight) out.push(tightness(l, !buses));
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
