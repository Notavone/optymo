import { useEffect, useState } from "react";
import { toProve, track } from "../../shared/rides.ts";
import type { Trip, TripAnswer } from "../../shared/trips.ts";
import { useUsername } from "./favorites.ts";
import { type Followed, mark } from "./followed.ts";
import { locate, locateError, whileOpen } from "./geolocate.ts";
import { type Coords, native } from "./native.ts";
import { askTracking, useTracked } from "./tracking.ts";

/**
 * Confirme les étapes en bus et à vélo du trajet suivi avec la position de l'appareil (shared/rides.ts), pour le Lignodex. Elle est
 * comparée ici et ne part pas au serveur. Le navigateur ne la donne que site à l'écran : il faut l'ouvrir au moins deux fois par étape.
 * L'application la suit tout le trajet (tracking.ts).
 * `shown` : le trajet ouvert, même s'il n'est pas suivi.
 */
export function useProof(followed: Followed | null, shown: { trip: Trip; paths: TripAnswer["paths"] } | null) {
  const username = useUsername();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = followed?.id, seen = followed?.seen ?? {};
  const due = username && id && shown ? toProve(seen, shown, Date.now()) : [];
  /** Faux si la position n'est sur aucune étape en cours. */
  const read = (id: string, coords: Coords) => {
    setError(null);
    const at = { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy };
    mark(id, (s) => track(s, shown!, at, Date.now()));
    return Object.keys(track({}, shown!, at, Date.now())).length > 0;
  };
  const waiting = due.length > 0;
  useEffect(() => {
    if (waiting && !native) return whileOpen((coords) => read(id!, coords));
  }, [waiting, id, shown?.trip]);
  useTracked((coords) => { if (username && id && shown && toProve(seen, shown, Date.now()).length) read(id, coords); });

  const legs = shown?.trip.legs.flatMap((l, i) => l.kind === "bus" || l.kind === "bike" ? [i] : []) ?? [];
  return {
    /** Faux sans compte, hors HTTPS ou sans bus ni vélo : rien à confirmer. */
    on: !!username && !!id && legs.length > 0,
    done: legs.filter((i) => seen[i]?.rides).length, total: legs.length,
    waiting,
    /** Une première position est lue sur une étape en cours : il en faut une autre plus loin. */
    begun: due.some(({ i }) => seen[i]),
    busy, error,
    /** Au clic : demande la position si elle ne l'a pas encore été. `on` : le trajet que ce clic fait suivre. */
    ask: (on = id) => {
      if (native) return void askTracking();
      if (!username || !on || !legs.length) return;
      setBusy(true);
      locate().then(({ coords }) => {
        if (!read(on, coords) && waiting) setError("Votre position n'est pas sur ce trajet, ou elle est trop imprécise.");
      }).catch((e) => setError(locateError(e))).finally(() => setBusy(false));
    },
  };
}
export type Proof = ReturnType<typeof useProof>;
