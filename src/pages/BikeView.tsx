import { type ReactNode, useState } from "react";
import { nearest } from "../../shared/bikes.ts";
import { type BikeStation, norm, useStops } from "../lib/api.ts";
import { readAt, useBikes } from "../lib/bikes.ts";
import DefectReport from "../components/DefectReport.tsx";
import PlaceList from "../components/PlaceList.tsx";
import { useFavorites, useSavedPlaces } from "../lib/favorites.ts";
import { useHere } from "../lib/geolocate.ts";
import { distance, findPlaces, foundSaved, usePois } from "../lib/places.ts";
import { go, href } from "../lib/route.ts";
import StationDetail, { Docks, OfflineStation } from "../components/StationDetail.tsx";
import { card, docksText, FavoriteButton, Icon, SearchField, secondary, Star, textLink, TwoPanes } from "../components/ui.tsx";

/** `m` : à quelle distance, quand la liste part d'un lieu. `old` : dernier nombre reçu, sans réseau, donc ni couleur ni places. */
function StationRow({ s, m, fav, current, old }: { s: BikeStation; m?: number; fav: boolean; current: boolean; old: boolean }) {
  return (
    <a href={href("velos", "station", s.code)} aria-current={current || undefined}
      className="block px-3 py-2.5 -outline-offset-2 hover:bg-azur-50 aria-current:bg-azur-100">
      <span className="flex items-baseline justify-between gap-3">
        <span className="flex min-w-0 items-center gap-1.5 font-semibold">{fav && <Star on className="size-4" />}{s.nom}</span>
        <span className="shrink-0 text-sm text-ardoise">
          <b className="font-display text-lg text-encre">{s.available ?? "?"}</b> {old ? s.available !== null && s.updated_at && `à ${readAt(s.updated_at)}` : `sur ${s.capacity ?? "?"}`}
        </span>
      </span>
      {!old && <Docks s={s} className="mt-1 h-2" />}
      {!old && fav && s.available !== null && <span className="mt-1 block text-sm text-ardoise">{docksText(s)}</span>}
      {m !== undefined && <span className="mt-1 block text-sm text-ardoise">à {distance(m)} à vol d'oiseau</span>}
    </a>
  );
}

function Stations({ code }: { code: string | null }) {
  const [q, setQ] = useState("");
  const { data, last, down } = useBikes();
  const stations = last ?? data;
  const favorites = useFavorites().bikes;
  const current = stations?.find((s) => s.code === code);
  const all = stations ?? [];
  const favs = favorites.flatMap((c) => all.find((s) => s.code === c) ?? []);
  const matches = all.filter((s) => norm(s.nom).includes(norm(q.trim())));
  // Un lieu cherché, sinon la position de l'appareil : elle ne quitte pas le navigateur.
  const { here, asked, error: hereError, ask } = useHere();
  const [spot, setSpot] = useState<{ nom: string; at: { lat: number; lng: number } } | null>(null);
  const from = spot?.at ?? (here && { lat: here.latitude, lng: here.longitude });
  const mine = foundSaved(useSavedPlaces());
  const { data: stops } = useStops();
  const pois = usePois(stations && !matches.length ? q : "");
  const elsewhere = stations && !matches.length ? findPlaces(q, stops ?? [], [], pois) : [];
  const read = all.filter((s) => s.available !== null);
  const bikes = read.reduce((n, s) => n + s.available!, 0);
  const empty = all.filter((s) => s.available === 0).map((s) => s.nom);

  const rows = (list: { s: BikeStation; m?: number }[]) => (
    <ul className="divide-y divide-trait overflow-hidden rounded-md bg-surface">
      {list.map(({ s, m }) => <li key={s.code}><StationRow s={s} m={m} fav={favorites.includes(s.code)} current={s.code === code} old={last !== null} /></li>)}
    </ul>
  );
  const plain = (list: BikeStation[]) => list.map((s) => ({ s }));
  const section = (title: ReactNode, list: ReactNode) => <section><h3 className="mb-2 text-lg">{title}</h3>{list}</section>;
  const list = (
    <div className="space-y-5">
      <SearchField value={q} onChange={setQ} label="Rechercher une station ou un lieu" placeholder="Station ou lieu"
        onEnter={() => { if (matches[0]) { go("velos", "station", matches[0].code); setQ(""); } }} />
      {down && (last
        ? <p role="status" className="rounded-md bg-or/20 px-3 py-2"><b>Hors connexion.</b> Derniers nombres reçus, à l'heure indiquée.</p>
        : <p className="text-vide" role="alert">Impossible de charger les stations. Nouvel essai dans une minute.</p>)}
      {!q && !here && (
        <button type="button" className={`${secondary} w-full`} onClick={ask}>
          <Icon name="position" className={`size-5 ${asked && !hereError ? "animate-pulse" : ""}`} />Autour de moi
        </button>
      )}
      {hereError && <p role="alert" className="text-vide">{hereError}</p>}
      {!q && !spot && favs.length > 0 && section("Vos favoris", rows(plain(favs)))}
      {!q && !spot && all.length > 0 && mine.map(({ kind, place }) =>
        <div key={kind}>{section(`Près de ${place.nom}`, rows(nearest(all, place.at!).slice(0, 2)))}</div>)}
      {q ? (
        matches.length > 0 ? section(`${matches.length} station${matches.length > 1 ? "s" : ""}`, rows(plain(matches)))
          : stations && section(elsewhere.length ? "Chercher autour de" : "Aucune station ni lieu à ce nom", elsewhere.length
            ? <PlaceList local={elsewhere} addresses={{ found: [], failed: false }} onPick={(x) => { setSpot({ nom: x.place.nom, at: x.place.at! }); setQ(""); }} />
            : <p className="text-ardoise">Essayez avec moins de lettres.</p>)
      ) : section(
        spot ? <>Autour de {spot.nom} <button type="button" className={`${textLink} ml-2 font-sans text-base`} onClick={() => setSpot(null)}>Effacer</button></>
          : here ? "Autour de moi" : "Toutes les stations",
        rows(from ? nearest(all, from) : plain(all)),
      )}
      <p className="text-sm text-ardoise">Nombre de vélos : données d'Optymo, <a className={textLink} href="https://opendatacommons.org/licenses/odbl/">licence ODbL</a>.</p>
    </div>
  );
  const detail = current
    ? (
      <article className="space-y-4 lg:sticky lg:top-6">
        <a href={href("velos")} className="inline-flex min-h-11 items-center gap-1 font-semibold text-azur-700 lg:hidden"><Icon name="back" />Toutes les stations</a>
        <div className={card}>
          <header className="mb-3 flex items-start justify-between gap-3">
            <h2 className="pt-1 text-3xl leading-tight">{current.nom}</h2>
            <FavoriteButton kind="bikes" code={current.code} name={current.nom} />
          </header>
          {last ? <OfflineStation s={current} /> : <StationDetail key={current.code} s={current} all={all} to={(c) => href("velos", "station", c)} />}
          <a className={`${secondary} mt-2`} href={href("carte", "velo", current.code)}><Icon name="carte" />Voir sur la carte</a>
        </div>
      </article>
    )
    : code && stations
    ? <p className={card}>Cette station n'existe pas ou plus. <a className="font-semibold text-azur-700 underline" href={href("velos")}>Voir toutes les stations</a></p>
    : data && (
      <div className={`${card} grid min-h-80 place-content-center justify-items-center gap-3 text-center lg:sticky lg:top-6`}>
        <h2 className="text-3xl">{last ? "Hors connexion" : read.length ? `${bikes} vélos disponibles` : "Pas de relevé récent"}</h2>
        <p className="max-w-sm text-ardoise">
          {!last && read.length > 0 && `dans ${read.length} stations. `}{!last && empty.length > 0 && `En ce moment, plus aucun vélo à : ${empty.join(", ")}.`}
        </p>
        <p className="max-w-sm text-ardoise">Choisissez une station pour voir ses vélos et ses habitudes.</p>
      </div>
    );
  return <TwoPanes list={list} detail={detail} open={code !== null} />;
}

export default function BikeView({ parts }: { parts: string[] }) {
  const reporting = parts[0] === "signaler";
  const tab = (to: string, label: string, on: boolean) => (
    <a href={to} aria-current={on ? "page" : undefined}
      className="flex min-h-12 items-center border-b-4 border-transparent font-semibold text-ardoise -outline-offset-2 hover:text-encre aria-[current=page]:border-azur-600 aria-[current=page]:text-encre">{label}</a>
  );
  return (
    <>
      <nav aria-label="Vélos" className="border-b border-trait bg-surface">
        <div className="mx-auto flex max-w-6xl gap-6 px-4">
          {tab(href("velos"), "Trouver un vélo", !reporting)}
          {tab(href("velos", "signaler"), "Vérifier ou signaler un vélo", reporting)}
        </div>
      </nav>
      {reporting
        ? <div className="mx-auto max-w-2xl p-4 lg:py-6"><DefectReport bike={parts[1] ?? null} /></div>
        : <Stations code={parts[0] === "station" ? parts[1] ?? null : null} />}
    </>
  );
}
