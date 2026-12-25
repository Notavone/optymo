import { useMemo, useState } from "react";
import { type Departures, parisDate, serviceDate, type StopDepartures, upcoming } from "../../shared/departures.ts";
import { dateTime, useNow, usePoll, useRetry } from "../lib/api.ts";
import { useFavorites } from "../lib/favorites.ts";
import { keptTimetable } from "../lib/offline.ts";
import { type Colors, LineBadge } from "./ui.tsx";

const PARIS = { timeZone: "Europe/Paris" };
const clock = new Intl.DateTimeFormat("fr-FR", { ...PARIS, hour: "2-digit", minute: "2-digit" });
const noon = (day: string) => Date.parse(`${day}T12:00:00Z`);
const dayName = (day: string) => new Date(noon(day)).toLocaleDateString("fr-FR", { ...PARIS, weekday: "long", day: "numeric", month: "long" });

/**
 * Horaires prévus d'un arrêt, jusqu'au jour `last`. `keptAt` : heure de leur téléchargement s'ils viennent de l'appareil.
 * Ni compte à rebours ni frise : rien ne doit y ressembler à du direct.
 */
function Schedule({ stop, last, keptAt, colors }: { stop: StopDepartures | null; last: string; keptAt?: number; colors: Colors }) {
  const minute = Math.floor(useNow() / 60_000);
  const next = useMemo(() => upcoming(stop ?? [], minute * 60_000), [stop, minute]);
  const [picked, setPicked] = useState<string | null>(null);

  if (stop === null) return <p>Nous n'avons pas d'horaire officiel d'Optymo pour cet arrêt. Il peut quand même être desservi.</p>;
  const today = parisDate(minute * 60_000);
  // La nuit, la veille reste proposée tant qu'il lui reste un départ.
  const first = next.length ? serviceDate(next[0].at) : today;
  const start = first < today ? first : today;
  if (start > last) {
    if (!keptAt) return <p>Optymo n'a pas encore publié la suite de ses horaires officiels.</p>;
    return (
      <p>
        Les horaires enregistrés sur cet appareil sont terminés{last && ` depuis le ${dayName(last)}`}. Cela ne veut pas dire qu'il n'y a
        pas de bus : ouvrez le site avec du réseau pour recevoir la suite.
      </p>
    );
  }
  const days: string[] = [];
  for (let t = noon(start); t <= noon(last); t += 24 * 3600_000) days.push(new Date(t).toISOString().slice(0, 10));
  // Le soir, après le dernier bus, la liste s'ouvre sur le prochain jour où il y en a un.
  const day = picked && days.includes(picked) ? picked : first;
  const rows = next.filter((d) => serviceDate(d.at) === day);
  return (
    <>
      {first > today && <p className="font-semibold">Plus de départ prévu aujourd'hui.</p>}
      <select aria-label="Jour des horaires prévus" value={day} onChange={(e) => setPicked(e.target.value)}
        className="h-11 w-full rounded-md border border-trait bg-surface px-3 font-semibold">
        {days.map((d) => <option key={d} value={d}>{d === today ? "Aujourd'hui, " : ""}{dayName(d)}</option>)}
      </select>
      {rows.length === 0 && <p className="py-4 text-ardoise">Aucun départ prévu ce jour-là.</p>}
      <ul className="divide-y divide-trait">
        {rows.map((d) => (
          <li key={`${d.ligne}|${d.destination}|${d.at}`} className="flex min-h-14 items-center gap-3 py-2">
            <LineBadge ligne={d.ligne} colors={colors} className="size-9 text-lg" />
            <span className="min-w-0 flex-1 leading-tight font-semibold text-pretty">{d.destination}</span>
            <span className="shrink-0 text-right">
              <span className="block text-sm text-ardoise">horaire prévu</span>
              <span className="block text-lg leading-tight font-semibold tabular-nums">{clock.format(d.at)}</span>
            </span>
          </li>
        ))}
      </ul>
      <p className="text-sm text-ardoise">
        Horaires officiels d'Optymo{keptAt && ` téléchargés le ${dateTime(new Date(keptAt).toISOString())}, enregistrés jusqu'au ${dayName(last)} inclus`}.
        Les retards et les suppressions n'y figurent pas.
      </p>
    </>
  );
}

/** Horaires prévus d'un arrêt sans aucun bus en direct : ni annonce d'Optymo, ni bus suivi. */
export function PlannedStop({ code, colors }: { code: string; colors: Colors }) {
  const { data, error, reload } = usePoll<Departures>(`/api/timetable?stops=${encodeURIComponent(code)}`, 3600_000);
  useRetry(error !== null, reload); // serveur tout juste démarré : horaires en chargement
  if (data) return <Schedule stop={data.stops[code]} last={data.last} colors={colors} />;
  return <p className="text-ardoise" role="status">{error ? "Les horaires prévus sont indisponibles pour l'instant." : "Chargement des horaires prévus…"}</p>;
}

/** À la place des prochains bus d'un arrêt quand le serveur ne répond pas (`useArrivals`). */
export default function OfflineStop({ code, colors }: { code: string; colors: Colors }) {
  const favorite = useFavorites().stops.includes(code);
  const kept = keptTimetable();
  const stop = kept?.stops[code];
  return (
    <>
      <p role="status" className="rounded-md bg-or/20 px-3 py-2">
        <b>Hors connexion.</b> Les bus en direct ne sont pas disponibles : le réseau est coupé ou le serveur ne répond pas. Ils reviendront d'eux-mêmes.
      </p>
      {kept && stop !== undefined ? <Schedule stop={stop} last={kept.last} keptAt={kept.at} colors={colors} /> : (
        <p>
          {favorite
            ? "Les horaires de cet arrêt ne sont pas encore enregistrés sur cet appareil. Ils le seront à la prochaine ouverture du site avec du réseau."
            : "Hors connexion, seuls les horaires de vos arrêts favoris sont disponibles. Une fois le réseau revenu, ajoutez cet arrêt à vos favoris (l'étoile) pour les retrouver ici."}
        </p>
      )}
    </>
  );
}
