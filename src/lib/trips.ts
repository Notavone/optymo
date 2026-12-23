import { useEffect, useState } from "react";
import type { Trip, TripAnswer, TripLeg, TripMode } from "../../shared/trips.ts";
import { HttpError, postJson } from "./api.ts";
import { locate, locateError } from "./geolocate.ts";
import { type Place, placeKey, placeOf } from "./places.ts";

/** `at` : heure choisie, au format d'un champ datetime-local. */
export type TripOptions = { when: "now" | "leave" | "arrive"; at: string; modes: TripMode[]; maxTransfers: number };
// Gardées d'une recherche à l'autre, comme le cadrage de la carte.
let saved: TripOptions = { when: "now", at: "", modes: ["bus", "velo", "pied"], maxTransfers: 2 };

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
  const [options, setOptions] = useState(saved);
  const [rev, setRev] = useState(0);
  const [state, setState] = useState<{ key: string; answer: TripAnswer | null; error: string | null; at: number }>({ key: "", answer: null, error: null, at: 0 });
  const same = from !== null && placeKey(from) === placeKey(to);
  const ask = from && to && !same && options.modes.length > 0 && (options.when === "now" || options.at !== "");
  const key = ask ? JSON.stringify([from, to, options]) : "";
  useEffect(() => {
    if (!key) return;
    let closed = false;
    const set = (answer: TripAnswer | null, error: string | null) => { if (!closed) setState({ key, answer, error, at: Date.now() }); };
    (async () => {
      const [a, b] = [await pointOf(from!), await pointOf(to!)];
      const { when, at, modes, maxTransfers } = options;
      return postJson<TripAnswer>("/api/trips", {
        from: a, to: b, modes, maxTransfers, arriveBy: when === "arrive", at: (when === "now" ? new Date() : new Date(at)).toISOString(),
      });
    })().then((answer) => set(answer, null), (e) => set(null, reason(e)));
    return () => { closed = true; };
  }, [key, rev]);

  const change = (o: Partial<TripOptions>) => setOptions((old) => (saved = { ...old, ...o }));
  const fresh = key !== "" && state.key === key;
  const answer = fresh ? state.answer : null;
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
    from, to, same, options, change, shift, answer,
    error: fresh ? state.error : null,
    loading: key !== "" && !fresh,
    at: fresh ? state.at : null,
    reload: () => { setState((s) => ({ ...s, key: "" })); setRev((r) => r + 1); },
    id: parts?.[2] ?? null,
    trip: answer?.trips.find((t) => t.id === parts?.[2]) ?? null,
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
  if (trip.disruptions.length) out.push(`Perturbation ligne ${[...new Set(trip.disruptions.map((d) => d.ligne))].join(", ")}`);
  return out;
}
export const FEW = 2;
