import { type ReactNode, useEffect, useRef, useState } from "react";
import { MAX_TRANSFERS, modesFor, type Trip, type TripMode } from "../../shared/trips.ts";
import { type BikeStation, norm, type Stop, time } from "../lib/api.ts";
import { useSavedPlaces } from "../lib/favorites.ts";
import { findPlaces, FOUND_HERE, type Found, foundSaved, type Place, useAddresses, usePois } from "../lib/places.ts";
import { href } from "../lib/route.ts";
import { dayOf, duration, isLive, localTime, minutes, type TripOptions, type Trips, warnings } from "../lib/trips.ts";
import PlaceList from "./PlaceList.tsx";
import { type Colors, Icon, LineBadge, LiveMark, Updated } from "./ui.tsx";

const MODES: { mode: TripMode; label: string; icon: "bus" | "velos" | "pied" }[] = [
  { mode: "bus", label: "Bus", icon: "bus" },
  { mode: "velo", label: "Vélo Optymo", icon: "velos" },
  { mode: "monvelo", label: "Mon vélo", icon: "velos" },
  { mode: "pied", label: "À pied", icon: "pied" },
];
const WHEN: [TripOptions["when"], string][] = [["now", "Maintenant"], ["leave", "Partir à"], ["arrive", "Arriver à"]];
const transfers = (n: number) => n === 0 ? "Sans correspondance" : `${n} correspondance${n > 1 ? "s" : ""} max`;

/** Champ d'un lieu : son nom, ou la frappe en cours et ses propositions. `to` : la recherche avec ce lieu. */
function PlaceField({ label, icon, place, stops, bikes, to, onEditing }: {
  label: string; icon: ReactNode; place: Place | null; stops: Stop[]; bikes: BikeStation[]; to: (x: Place) => string; onEditing: (on: boolean) => void;
}) {
  const [q, setQ] = useState<string | null>(null); // null : pas de frappe en cours
  const input = useRef<HTMLInputElement>(null);
  const mine = foundSaved(useSavedPlaces());
  const pois = usePois(q ?? "");
  const local = q?.trim() ? [...mine.filter((x) => norm(x.place.nom).startsWith(norm(q.trim()))), ...findPlaces(q, stops, bikes, pois)] : [...mine, FOUND_HERE];
  const addresses = useAddresses(q ?? "");
  const first: Found | undefined = q?.trim() ? local[0] ?? addresses.found?.[0] : undefined;
  const edit = (v: string | null) => { setQ(v); onEditing(v !== null); };
  const close = () => { edit(null); input.current?.blur(); }; // au clavier, c'est le lien choisi qui a le focus
  useEffect(() => () => onEditing(false), [onEditing]); // page quittée champ ouvert : `onBlur` n'a pas lieu
  return (
    // Changer de fenêtre fait perdre le focus sans changer d'élément actif : on garde alors la frappe.
    <div onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget) && e.target !== document.activeElement) edit(null); }}>
      <label className="flex min-h-11 items-center gap-2 rounded-md bg-brume px-3">
        <span className="text-ardoise">{icon}</span>
        <span className="sr-only">{label}</span>
        <input ref={input} type="text" autoComplete="off" value={q ?? place?.nom ?? ""} onFocus={() => { if (q === null) edit(""); }} onChange={(e) => edit(e.target.value)}
          placeholder={q === null || !place ? label : place.nom}
          onKeyDown={(e) => {
            if (e.key === "Enter" && first) location.hash = to(first.place);
            if (e.key === "Escape" || (e.key === "Enter" && first)) close();
          }}
          className="h-11 min-w-0 flex-1 bg-transparent text-ellipsis outline-none placeholder:text-ardoise" />
      </label>
      {q !== null && <PlaceList local={local} addresses={addresses} to={(x) => to(x.place)} onPick={close} />}
    </div>
  );
}

export const toggleClass = "flex min-h-11 items-center justify-center gap-1.5 rounded-md border border-trait px-2 font-semibold text-ardoise hover:bg-azur-50 aria-pressed:border-azur-600 aria-pressed:bg-azur-50 aria-pressed:text-azur-700 disabled:opacity-50";

function Options({ options, change }: Pick<Trips, "options" | "change">) {
  return (
    <div className="space-y-3">
      <div role="group" aria-label="Quand" className="grid grid-cols-3 gap-2">
        {WHEN.map(([when, label]) => (
          <button key={when} type="button" aria-pressed={options.when === when} className={toggleClass}
            onClick={() => change({ when, at: options.at || localTime(Date.now()) })}>{label}</button>
        ))}
      </div>
      {options.when !== "now" && (
        <input type="datetime-local" aria-label={options.when === "leave" ? "Partir à" : "Arriver à"} value={options.at} min={localTime(Date.now())}
          onChange={(e) => { if (e.target.value) change({ at: e.target.value }); }} className="h-11 w-full rounded-md border border-trait bg-surface px-3" />
      )}
      <ModeOptions options={options} change={change} />
    </div>
  );
}

type Ways = Pick<TripOptions, "modes" | "maxTransfers" | "wheelchair">;
/** Modes, fauteuil et correspondances. */
export function ModeOptions({ options, change }: { options: Ways; change: (o: Partial<Ways>) => void }) {
  const { wheelchair } = options, modes = modesFor(options.modes, wheelchair);
  return (
    <>
      <div role="group" aria-label="Se déplacer avec" className="grid grid-cols-2 gap-2">
        {MODES.map(({ mode, label, icon }) => {
          const on = modes.includes(mode);
          return (
            <button key={mode} type="button" aria-pressed={on} disabled={!modesFor([mode], wheelchair).length} className={toggleClass}
              onClick={() => change({ modes: on ? options.modes.filter((m) => m !== mode) : [...options.modes, mode] })}>
              <Icon name={icon} />{label}
            </button>
          );
        })}
      </div>
      <button type="button" aria-pressed={wheelchair} className={`${toggleClass} w-full`} onClick={() => change({ wheelchair: !wheelchair })}>
        <Icon name="fauteuil" />Accessible en fauteuil
      </button>
      {wheelchair && (
        <p className="text-sm text-ardoise">
          Vélos non proposés. Accès des arrêts et des bus d'après les horaires officiels d'Optymo, escaliers évités d'après OpenStreetMap.
        </p>
      )}
      {modes.length === 0 && <p role="alert" className="text-vide">Choisissez au moins un mode.</p>}
      {options.modes.includes("bus") && (
        <select aria-label="Correspondances" value={options.maxTransfers} onChange={(e) => change({ maxTransfers: Number(e.target.value) })}
          className="h-11 w-full rounded-md border border-trait bg-surface px-3">
          {Array.from({ length: MAX_TRANSFERS + 1 }, (_, n) => <option key={n} value={n}>{transfers(n)}</option>)}
        </select>
      )}
    </>
  );
}

const summary = (o: TripOptions) =>
  [o.when === "now" ? "Maintenant" : `${o.when === "leave" ? "Partir" : "Arriver"} ${[dayOf(o.at), time(o.at)].filter(Boolean).join(" ")}`, waysOf(o)].join(" · ");
export const waysOf = ({ modes, maxTransfers, wheelchair }: Ways) => [
  MODES.filter((m) => modesFor(modes, wheelchair).includes(m.mode)).map((m) => m.label).join(", ") || "Aucun mode",
  ...(modes.includes("bus") ? [transfers(maxTransfers)] : []),
  ...(wheelchair ? ["Accessible en fauteuil"] : []),
].join(" · ");

function Result({ trip, to, colors }: { trip: Trip; to: string; colors: Colors }) {
  const alerts = warnings(trip), day = dayOf(trip.start);
  return (
    <a href={to} className="block rounded-md border border-trait px-3 py-2 -outline-offset-2 hover:border-azur-600 hover:bg-azur-50">
      <span className="flex items-baseline justify-between gap-2 font-display text-lg font-bold">
        <span className="tabular-nums">{time(trip.start)} – {time(trip.end)}{day && <span className="ml-1.5 text-base font-semibold text-ardoise">{day}</span>}</span>
        <span>{duration(trip)}</span>
      </span>
      <span className="mt-1 flex flex-wrap items-center gap-1.5 text-sm">
        {trip.legs.filter((l) => l.kind !== "walk").map((l, i) => (
          <span key={i} className="flex items-center gap-1.5">
            {i > 0 && <span aria-hidden="true" className="text-ardoise">›</span>}
            {l.kind === "bus" ? <><LineBadge ligne={l.ligne} colors={colors} className="size-7 text-sm" />{isLive(l) && <LiveMark />}</> : (
              <span className="flex items-center gap-1 text-bien"><Icon name="velos" /><span className="sr-only">Vélo</span>{minutes((Date.parse(l.end) - Date.parse(l.start)) / 1000)} min</span>
            )}
          </span>
        ))}
        {trip.walk > 0 && <span className="flex items-center text-ardoise"><Icon name="pied" />{minutes(trip.walk)} min<span className="sr-only"> à pied</span></span>}
      </span>
      {alerts.length > 0 && (
        <span className="mt-1 flex items-start gap-1.5 text-sm font-semibold text-vide"><Icon name="attention" className="mt-0.5 size-4" />{alerts.join(" · ")}</span>
      )}
    </a>
  );
}

const small = "flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-md px-2 font-semibold text-azur-700 hover:bg-azur-50 disabled:opacity-50";

/** Barre de recherche dépliée en itinéraire : les lieux, les options, puis les trajets. Repliée une fois un trajet choisi. */
export default function TripSearch({ trips, stops, bikes, colors }: { trips: Trips; stops: Stop[]; bikes: BikeStation[]; colors: Colors }) {
  const { from, to, options, answer, error, loading, page } = trips;
  const [editing, setEditing] = useState(false); // un champ ouvert : ses propositions prennent la place des trajets
  const [open, setOpen] = useState(false); // options, sur téléphone
  if (trips.trip) {
    return (
      <a href={page(from, to)} title="Revenir aux trajets proposés"
        className="flex min-h-11 items-center gap-2 rounded-md bg-surface px-3 font-semibold shadow-flottant hover:bg-azur-50">
        <Icon name="back" className="size-5 text-ardoise" />
        <span className="min-w-0 truncate">{from?.nom} → {to?.nom}</span>
      </a>
    );
  }
  return (
    <section aria-label="Itinéraire" className="flex max-h-[calc(100dvh-6rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] flex-col rounded-lg bg-surface shadow-flottant">
      <div className="space-y-2 p-3">
        <div className="flex gap-2">
          <div className="min-w-0 flex-1 space-y-2">
            <PlaceField label="Départ" icon={<Icon name="recentrer" />} place={from} stops={stops} bikes={bikes} to={(x) => page(x, to)} onEditing={setEditing} />
            <PlaceField label="Arrivée" icon={<Icon name="lieu" />} place={to} stops={stops} bikes={bikes} to={(x) => page(from, x)} onEditing={setEditing} />
          </div>
          <div className="flex flex-col gap-2">
            <a href={href("carte")} aria-label="Fermer l'itinéraire" title="Fermer l'itinéraire" className="grid size-11 place-items-center rounded-md hover:bg-azur-50"><Icon name="close" /></a>
            <a href={page(to, from)} aria-label="Inverser départ et arrivée" title="Inverser départ et arrivée" className="grid size-11 place-items-center rounded-md hover:bg-azur-50"><Icon name="echanger" /></a>
          </div>
        </div>
        {!editing && (
          <>
            <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
              className="flex min-h-11 w-full items-center rounded-md border border-trait px-3 py-1.5 text-left text-sm leading-snug font-semibold text-azur-700 md:hidden">
              {summary(options)}
            </button>
            <div className={open ? "" : "hidden md:block"}><Options options={options} change={trips.change} /></div>
          </>
        )}
      </div>
      {!editing && (
        <div className="relative min-h-0 overflow-y-auto border-t border-trait p-3 empty:hidden">
          {trips.same && <p className="text-ardoise">Le départ et l'arrivée sont au même endroit.</p>}
          {!to && !trips.same && <p className="text-ardoise">Choisissez une arrivée.</p>}
          {!from && to && <p className="text-ardoise">Choisissez un départ.</p>}
          {loading && <p role="status" className="text-ardoise">Calcul des trajets…</p>}
          {error && <p role="alert" className="text-vide">{error}</p>}
          {answer && !answer.timetable && options.modes.includes("bus") && <p className="mb-2 text-vide">Aucun horaire de bus publié pour ce jour.</p>}
          {answer && trips.id && !loading && <p className="mb-2 text-ardoise">Ce trajet n'est plus proposé. Voici les autres.</p>}
          {answer && !answer.trips.length && <p className="text-ardoise">Aucun trajet trouvé. Essayez une autre heure, un autre mode ou plus de correspondances.</p>}
          {answer && (
            <ul className="space-y-2">
              {answer.trips.map((t) => <li key={t.id}><Result trip={t} to={page(from, to, options, t.id)} colors={colors} /></li>)}
            </ul>
          )}
          {(answer || error) && (
            <div className="mt-2 flex flex-wrap items-center">
              {answer && <button type="button" className={small} disabled={options.when === "now"} onClick={() => trips.shift(-1)}>Plus tôt</button>}
              <button type="button" className={small} disabled={loading} onClick={trips.reload}><Icon name="actualiser" />Actualiser</button>
              {answer && <button type="button" className={small} onClick={() => trips.shift(1)}>Plus tard</button>}
              {answer && <button type="button" className={`${small} min-w-full`} onClick={trips.repeat}><Icon name="cloche" />Répéter ce trajet chaque semaine</button>}
              <Updated at={answer && trips.at} className="w-full text-center" />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
