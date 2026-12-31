import { useEffect, useMemo, useState } from "react";
import { type BikeStation, dateTime, store, stored, time, usePoll } from "./api.ts";
import { useSilence } from "./arrivals.ts";

const KEY = "optymo-velos";

/**
 * Stations et leurs vélos ; la dernière réponse reste sur l'appareil. Quand le serveur ne répond plus, `last` porte ses nombres,
 * à montrer avec leur heure, et `data` n'en a plus aucun : d'anciens nombres passeraient pour du direct sur la carte.
 */
export function useBikes() {
  const { data, error, at } = usePoll<BikeStation[]>("/api/bikes", 60_000);
  const { silent } = useSilence("velos", at ?? 0);
  const [kept] = useState(() => stored<BikeStation[]>(KEY));
  useEffect(() => { if (data) store(KEY, data); }, [data]);
  const down = silent || error !== null;
  const last = down ? data ?? kept : null;
  const blank = useMemo(() => last?.map((s) => ({ ...s, available: null })) ?? null, [last]);
  return { data: down ? blank : data, last, down };
}

/** « 17:42 », avec la date si ce n'est pas aujourd'hui. */
export const readAt = (iso: string) => new Date(iso).toDateString() === new Date().toDateString() ? time(iso) : `le ${dateTime(iso)}`;
