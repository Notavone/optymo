import { useMemo, useState } from "react";
import { MapContainer, CircleMarker, TileLayer } from "react-leaflet";
import { minutesTo, useArrivals, useSilence } from "../lib/arrivals.ts";
import { type Bus, type Line, norm, type Prediction, type Stop, useNow, usePoll, useStops } from "../lib/api.ts";
import { readAt, useBikes } from "../lib/bikes.ts";
import { stopsByStation } from "../lib/mapIcons.ts";
import BusMarker from "../components/BusMarker.tsx";
import { useFavorites } from "../lib/favorites.ts";
import LineLayer from "../components/LineLayer.tsx";
import { OSM } from "./MapView.tsx";
import { go, href } from "../lib/route.ts";
import StopDetail from "../components/StopDetail.tsx";
import { isSubStop } from "../../shared/types.ts";
import { bikesText, card, type Colors, FavoriteButton, Icon, LineBadge, LiveMark, Neighbour, SearchField, secondary, Star, TwoPanes } from "../components/ui.tsx";

/** Un arrêt favori et ses deux prochains bus. */
function FavoriteStop({ stop, colors, current }: { stop: Stop; colors: Colors; current: boolean }) {
  const { data, error, at } = usePoll<{ predictions: Prediction[] }>(`/api/stops/${encodeURIComponent(stop.code)}/predictions`, 30_000);
  const now = useNow();
  const { silent, old } = useSilence(stop.code, at ?? 0);
  const down = error !== null || silent;
  const predictions = down || old ? undefined : data?.predictions;
  return (
    <a href={href("arrets", stop.code)} aria-current={current || undefined}
      className="block rounded-md bg-surface px-3 py-2.5 hover:bg-azur-50 aria-current:ring-2 aria-current:ring-azur-600">
      <span className="flex items-center gap-2 font-semibold"><Star on className="size-4" />{stop.nom}</span>
      <span className="mt-1.5 flex min-h-6 flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        {down && <span className="text-ardoise">Bus en direct indisponibles, voir l'arrêt</span>}
        {predictions?.slice(0, 3).map((p) => (
          <span key={`${p.pupitre}|${p.course}`} className="flex items-center gap-1.5">
            <LineBadge ligne={p.ligne} colors={colors} className="size-6 text-sm" />
            {minutesTo(Date.parse(p.eta_at), now) || "< 1"} min
            <LiveMark confidence={p.confidence} />
          </span>
        ))}
        {predictions?.length === 0 && <span className="text-ardoise">Aucun bus en route, voir les horaires prévus</span>}
      </span>
    </a>
  );
}

/** Aperçu de la carte : l'arrêt et les bus qui y viennent. Un clic ouvre la vraie carte. */
function MiniMap({ stop, lines, buses, coming, colors }: { stop: Stop; lines: Line[]; buses: Bus[]; coming: Set<string>; colors: Colors }) {
  const shown = buses.filter((b) => coming.has(b.pupitre));
  const lignes = new Set(shown.map((b) => b.ligne));
  return (
    <div className="relative h-56 overflow-hidden rounded-lg">
      <MapContainer center={[stop.lat, stop.lng]} zoom={14} className="isolate h-full" zoomControl={false} dragging={false}
        scrollWheelZoom={false} doubleClickZoom={false} touchZoom={false} keyboard={false}>
        <TileLayer {...OSM} />
        <LineLayer lines={lines.filter((l) => lignes.has(l.ligne))} colors={colors} front={null} width={4} />
        <CircleMarker center={[stop.lat, stop.lng]} radius={9} interactive={false}
          pathOptions={{ color: "var(--color-encre)", weight: 4, fillColor: "var(--color-surface)", fillOpacity: 1 }} />
        {shown.map((b) => <BusMarker key={b.pupitre} bus={b} lines={lines} colors={colors} interactive={false} />)}
      </MapContainer>
      <a href={href("carte", "arret", stop.code)} className="group absolute inset-0 flex items-end p-3">
        <span className={`${secondary} group-hover:border-azur-600 group-hover:bg-azur-50`}><Icon name="carte" />Voir sur la carte</span>
      </a>
    </div>
  );
}

const WAIT_MS = 15 * 60_000; // attente du premier bus à partir de laquelle la station de vélos passe devant

function StopPage({ stop, stops, lines, colors }: { stop: Stop; stops: Stop[]; lines: Line[]; colors: Colors }) {
  const arrivals = useArrivals(stop.code);
  const { data: buses } = usePoll<Bus[]>("/api/bus", 15_000);
  // La station de vélos voisine : avant les bus s'il faut les attendre et qu'elle a des vélos, sinon après.
  const { data: live, last } = useBikes();
  const bikes = last ?? live;
  const near = useMemo(() => stopsByStation(stops.filter((s) => !isSubStop(s.code)), bikes ?? []), [stops, bikes]);
  const station = bikes?.find((b) => near.get(b.code)?.stop.code === stop.code);
  const [bus] = arrivals.rows;
  const wait = arrivals.offline || (!arrivals.loading && !(bus?.eta && bus.eta - Date.now() <= WAIT_MS));
  const stationFirst = wait && (station?.available ?? 0) > 0;
  const byBike = station && (
    <Neighbour icon="velos" to={href("velos", "station", station.code)} m={near.get(station.code)!.m} name={`Station vélo ${station.nom}`}
      info={station.available === null ? undefined : `${bikesText(station.available)}${last && station.updated_at ? ` à ${readAt(station.updated_at)}` : ""}`} />
  );
  const coming = new Set(arrivals.rows.flatMap((r) => (r.ours ? [r.ours.pupitre] : [])));
  return (
    <article className="space-y-4">
      <a href={href("arrets")} className="inline-flex min-h-11 items-center gap-1 font-semibold text-azur-700 lg:hidden"><Icon name="back" />Tous les arrêts</a>
      <div className={card}>
        <header className="mb-5 flex items-start justify-between gap-3">
          <h2 className="pt-1 text-3xl leading-tight">{stop.nom}</h2>
          <FavoriteButton kind="stops" code={stop.code} name={stop.nom} />
        </header>
        {stationFirst && <div className="mb-4">{byBike}</div>}
        <StopDetail code={stop.code} accessible={stop.accessible} arrivals={arrivals} lines={lines} colors={colors} />
        {!stationFirst && byBike && <div className="mt-4">{byBike}</div>}
      </div>
      {!arrivals.offline && (
        <>
          <MiniMap stop={stop} lines={lines} buses={buses ?? []} coming={coming} colors={colors} />
          {arrivals.rows.length > 0 && <p className="max-w-prose text-sm text-ardoise">
            Le grand chiffre est notre estimation, calculée d'après la position GPS du bus. {isSubStop(stop.code)
              ? "Elle ne couvre que les bus déjà en route."
              : "Elle couvre les bus en route et leur trajet suivant, après le terminus ; pour les départs d'après, seule l'annonce d'Optymo est connue."} Touchez un bus pour le suivre sur la carte.
          </p>}
        </>
      )}
    </article>
  );
}

export default function StopView({ code, lines, colors }: { code: string | null; lines: Line[]; colors: Colors }) {
  const [q, setQ] = useState("");
  const { data: stops, error } = useStops();
  const favorites = useFavorites().stops;
  const current = stops?.find((s) => s.code === code);
  const favStops = favorites.flatMap((c) => stops?.find((s) => s.code === c) ?? []);
  const matches = (stops ?? []).filter((s) => norm(s.nom).includes(norm(q.trim())));

  const list = (
    <div className="space-y-5">
      <h2 className="text-2xl lg:sr-only">Prochains bus à un arrêt</h2>
      <SearchField value={q} onChange={setQ} label="Rechercher un arrêt" placeholder="Rechercher un arrêt"
        onEnter={() => { if (matches[0]) { go("arrets", matches[0].code); setQ(""); } }} />
      {!q && favStops.length > 0 && (
        <section>
          <h3 className="mb-2 text-lg">Vos favoris</h3>
          <div className="space-y-2">
            {favStops.map((s) => <FavoriteStop key={s.code} stop={s} colors={colors} current={s.code === code} />)}
          </div>
        </section>
      )}
      <section>
        <h3 className="mb-2 text-lg">{q ? `${matches.length} arrêt${matches.length > 1 ? "s" : ""}` : "Tous les arrêts"}</h3>
        {error && <p className="text-vide" role="alert">Impossible de charger la liste des arrêts. Rechargez la page.</p>}
        {stops && matches.length === 0 && <p className="text-ardoise">Aucun arrêt ne porte ce nom. Essayez avec moins de lettres.</p>}
        <ul className="divide-y divide-trait overflow-y-auto rounded-md bg-surface lg:max-h-[55vh]">
          {matches.map((s) => (
            <li key={s.code}>
              <a href={href("arrets", s.code)} aria-current={s.code === code || undefined}
                className="flex min-h-11 items-center px-3 -outline-offset-2 hover:bg-azur-50 aria-current:bg-azur-100 aria-current:font-semibold">
                {s.nom}
              </a>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
  const detail = current
    ? <StopPage key={current.code} stop={current} stops={stops!} lines={lines} colors={colors} />
    : code && stops
    ? <p className={card}>Cet arrêt n'existe pas ou plus. <a className="font-semibold text-azur-700 underline" href={href("arrets")}>Voir tous les arrêts</a></p>
    : (
      <div className={`${card} grid min-h-80 place-content-center justify-items-center gap-3 text-center`}>
        <h2 className="text-2xl">Quel arrêt ?</h2>
        <p className="max-w-sm text-ardoise">Choisissez un arrêt dans la liste, ou repérez-le sur la carte. L'étoile le garde en tête de liste.</p>
        <a className={secondary} href={href("carte")}><Icon name="carte" />Ouvrir la carte</a>
      </div>
    );
  return <TwoPanes list={list} detail={detail} open={code !== null} />;
}
