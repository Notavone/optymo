import type { ReactNode } from "react";
import { nearest } from "../../shared/bikes.ts";
import type { BusLeg, Expected, Trip, TripLeg, Unsure } from "../../shared/trips.ts";
import { type BikeStation, type Line, time } from "../lib/api.ts";
import { native } from "../lib/native.ts";
import { distance } from "../lib/places.ts";
import { href } from "../lib/route.ts";
import { dayOf, duration, FEW, isLive, minutes, tightness } from "../lib/trips.ts";
import { LegReport } from "./BusReport.tsx";
import DepartAlert from "./DepartAlert.tsx";
import { LegAlert } from "./GetOffAlert.tsx";
import { bikesText, type Colors, Icon, LineBadge, LiveMark, secondary, textLink } from "./ui.tsx";

const when = (iso: string) => [dayOf(iso), time(iso)].filter(Boolean).join(" ");
const meters = (m: number) => m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} km`;

function Warning({ children }: { children: ReactNode }) {
  return <p className="mt-1 flex items-start gap-1.5 text-sm font-semibold text-vide"><Icon name="attention" className="mt-0.5 size-4" /><span>{children}</span></p>;
}

const UNSURE: Record<Exclude<Unsure, "path">, string> = { bus: "ce bus", on: "l'arrêt de montée", off: "l'arrêt de descente" };
/** En fauteuil : ce dont l'accès est inconnu à cette étape. */
function Access({ unsure }: { unsure?: Unsure[] }) {
  if (!unsure) return null;
  const names = unsure.flatMap((u) => u === "path" ? [] : [UNSURE[u]]);
  return (
    <Warning>
      {names.length ? `Accès en fauteuil non garanti : aucune information sur ${new Intl.ListFormat("fr").format(names)}` : "Accès en fauteuil non vérifié sur ce chemin"}
    </Warning>
  );
}

/** « 4 vélos prévus », « 4 vélos en ce moment », « d'habitude 4 vélos »… En rouge s'il en reste peu. */
function Count({ of: { count, usual, now }, one, many }: { of: Expected; one: string; many: string }) {
  if (count === null) return <p className="text-sm text-ardoise">Nombre de {many} inconnu</p>;
  const n = `${count} ${count > 1 ? many : one}`;
  const text = usual ? `D'habitude ${n} à cette heure` : now ? `${n} en ce moment` : `${n} prévu${one === "place" ? "e" : ""}${count > 1 ? "s" : ""}`;
  return count <= FEW ? <Warning>{text}</Warning> : <p className="text-sm text-ardoise">{text}</p>;
}

function Bus({ leg, first, colors, lines }: { leg: BusLeg; first: boolean; colors: Colors; lines: Line[] }) {
  const [on, off] = [leg.stops[0], leg.stops.at(-1)!];
  const name = ({ code, nom }: typeof on) => code ? <a className={textLink} href={href("carte", "arret", code)}>{nom}</a> : <b>{nom}</b>;
  return (
    <>
      <p className="flex items-center gap-2"><LineBadge ligne={leg.ligne} colors={colors} className="size-8" /><b className="leading-tight">vers {leg.course}</b></p>
      <p className="mt-1">Monter à {name(on)}</p>
      <p className="text-sm text-ardoise">{leg.pupitre ? <>{isLive(leg) && <LiveMark confidence={leg.confidence} />} Notre prévision, bus suivi en direct</> : "Horaire théorique"}</p>
      <LegReport leg={leg} lines={lines} />
      <Access unsure={leg.unsure} />
      {leg.tight && <Warning>{tightness(leg, first)}</Warning>}
      {leg.next && (
        <p className="text-sm text-ardoise">Si vous le ratez : ligne {leg.next.ligne}, {when(leg.next.at)}{leg.next.unsure && " (accès en fauteuil non garanti)"}</p>
      )}
      {leg.stops.length > 2 ? (
        <details className="my-1">
          <summary className="min-h-11 content-center text-sm font-semibold text-azur-700">{leg.stops.length - 1} arrêts, {duration(leg)}</summary>
          <ul className="text-sm text-ardoise">
            {leg.stops.slice(1, -1).map((s, i) => <li key={i}><span className="tabular-nums">{time(s.at)}</span> {s.nom}</li>)}
          </ul>
        </details>
      ) : <p className="my-1 text-sm text-ardoise">1 arrêt, {duration(leg)}</p>}
      <p>Descendre à {name(off)} à <b className="tabular-nums">{time(leg.end)}</b></p>
      <LegAlert leg={leg} />
    </>
  );
}

/** Où aller si la station de départ se vide avant qu'on arrive. Le nombre est l'actuel : aucune heure n'est promise. */
function PlanB({ of: { code, bikes }, all }: { of: { code: string; bikes: Expected }; all: BikeStation[] }) {
  const s = all.find((x) => x.code === code);
  if (!s || bikes.count === null || bikes.usual || bikes.count > FEW) return null;
  const [next] = nearest(all, s, (x) => x !== s && (x.available ?? 0) >= 2);
  return next && (
    <p className="mt-1 text-sm">
      {bikes.count ? "Si elle est vide" : "Vélos les plus proches"} : <a className={textLink} href={href("carte", "velo", next.s.code)}>{next.s.nom}</a>, à {distance(next.m)} à vol d'oiseau, {bikesText(next.s.available!)} en ce moment
    </p>
  );
}

function Step({ leg, first, colors, lines, bikes }: { leg: TripLeg; first: boolean; colors: Colors; lines: Line[]; bikes: BikeStation[] }) {
  if (leg.kind === "bus") return <Bus leg={leg} first={first} colors={colors} lines={lines} />;
  const length = `${duration(leg)}, ${leg.approx ? "environ " : ""}${meters(leg.meters)}`;
  if (leg.kind === "bike") {
    const station = ({ code, nom }: { code: string; nom: string }) => <a className={textLink} href={href("carte", "velo", code)}>{nom}</a>;
    return (
      <>
        <p className="flex items-center gap-2"><Icon name="velos" className="size-5 text-bien" /><span>Prendre un vélo à {station(leg.from)}</span></p>
        {/* 0 : seulement un trajet partagé ou suivi, la recherche ne le proposerait plus. */}
        {leg.from.bikes.count === 0 && !leg.from.bikes.usual
          ? <Warning>Il n'y a plus de vélo à {leg.from.nom}</Warning>
          : <Count of={leg.from.bikes} one="vélo" many="vélos" />}
        <PlanB of={leg.from} all={bikes} />
        <p className="my-1 text-sm text-ardoise">{length}, prise et retour du vélo compris</p>
        <p>Le rendre à {station(leg.to)}</p>
        <Count of={leg.to.places} one="place" many="places" />
      </>
    );
  }
  return (
    <>
      <p className="flex items-center gap-2">
        {leg.kind === "walk" ? <Icon name="pied" /> : <Icon name="velos" className="size-5 text-bien" />}
        <span>{leg.kind === "walk" ? "Marcher" : "Rouler avec votre vélo"} jusqu'à <b>{leg.to ?? "l'arrivée"}</b></span>
      </p>
      <p className="text-sm text-ardoise">{length}</p>
      <Access unsure={leg.unsure} />
    </>
  );
}

/** Étapes d'un trajet, dans le panneau de la carte. */
export default function TripDetail({ trip, colors, lines, bikes, onRepeat }: { trip: Trip; colors: Colors; lines: Line[]; bikes: BikeStation[]; onRepeat: () => void }) {
  const bus = trip.legs.findIndex((l) => l.kind === "bus");
  const parts = [trip.walk > 0 && `${minutes(trip.walk)} min à pied`, trip.bike > 0 && `${minutes(trip.bike)} min à vélo`].filter(Boolean);
  return (
    <div className="space-y-4">
      <p className="text-ardoise">{[dayOf(trip.start), duration(trip)].filter(Boolean).join(", ")}{parts.length > 0 && `, dont ${parts.join(" et ")}`}</p>
      {trip.disruptions.map((d, i) => <Warning key={i}>Ligne {d.ligne}, perturbation en cours : {d.label}</Warning>)}
      <div className="space-y-2">
        {native?.notifications ? Date.parse(trip.start) > Date.now() && (
          <p className="text-sm text-ardoise">En suivant ce trajet, vous êtes prévenu 10 min avant le départ, au moment de partir, puis si le bus a du retard. {native.activity ? "L'écran verrouillé montre" : "Une notification montre"} son heure en direct.</p>
        ) : <DepartAlert trip={trip} />}
        <button type="button" className={`${secondary} w-full`} onClick={onRepeat}>Répéter ce trajet chaque semaine</button>
      </div>
      <ol>
        {trip.legs.map((leg, i) => (
          <li key={i} className="grid grid-cols-[3.25rem_1fr] gap-3">
            <span className="pt-0.5 font-display font-bold tabular-nums">{time(leg.start)}</span>
            <div className="border-l-2 border-trait pb-5 pl-4"><Step leg={leg} first={i === bus} colors={colors} lines={lines} bikes={bikes} /></div>
          </li>
        ))}
        <li className="grid grid-cols-[3.25rem_1fr] gap-3">
          <span className="font-display font-bold tabular-nums">{time(trip.end)}</span>
          <b className="flex items-center gap-2 pl-4"><Icon name="lieu" />Arrivée</b>
        </li>
      </ol>
    </div>
  );
}
