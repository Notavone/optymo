// Horaires prévus, affichés sans réseau (gardés sur l'appareil) ou sans bus en direct : envoyés par `departures` (server/timetable.ts), lus par
// src/components/OfflineStop.tsx.

/** Départs par ligne et destination. `at` en minutes : la première depuis 1970, les suivantes depuis la précédente (deux fois plus court). */
export type StopDepartures = {
  ligne: string;
  destination: string;
  at: number[];
}[];
/** `last` : dernier jour de service couvert ("2026-12-30"). Arrêt à null : aucun départ dans tout l'horaire officiel. */
export type Departures = {
  last: string;
  stops: Record<string, StopDepartures | null>;
};

const NIGHT_MS = 3 * 3600_000;
const PARIS_DAY = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Paris",
});
/** Date à Paris ("2026-12-24"). */
export const parisDate = (ms: number) => PARIS_DAY.format(ms);
/** Jour auquel un voyageur rattache un départ : la nuit, jusqu'à 3 h, compte avec la veille. */
export const serviceDate = (ms: number) => parisDate(ms - NIGHT_MS);

/** Départs à venir, dans l'ordre, en ms ; celui de la minute en cours compte encore. */
export function upcoming(stop: StopDepartures, now: number) {
  return stop.flatMap(({ ligne, destination, at }) => {
    let minute = 0;
    return at.map((m) => ({ ligne, destination, at: (minute += m) * 60_000 }));
  }).filter((d) => d.at > now - 60_000).sort((a, b) => a.at - b.at);
}
