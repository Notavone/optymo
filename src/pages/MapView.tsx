import L from "leaflet";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { Circle, CircleMarker, MapContainer, Marker, Pane, TileLayer, Tooltip, useMap, useMapEvents, ZoomControl } from "react-leaflet";
import { type Arrivals, minutesTo, useArrivals } from "../lib/arrivals.ts";
import { type Bus, type Line, type Service, time, useNow, usePoll, useStops } from "../lib/api.ts";
import { useBikes } from "../lib/bikes.ts";
import BusMarker, { shownAt } from "../components/BusMarker.tsx";
import { PlaceReport, useBusNext } from "../components/BusReport.tsx";
import { LineAlertHint } from "../components/FavoriteLines.tsx";
import FindBus from "../components/FindBus.tsx";
import Finder from "../components/Finder.tsx";
import { useFavorites } from "../lib/favorites.ts";
import { useHere } from "../lib/geolocate.ts";
import { type Coords, native } from "../lib/native.ts";
import { useShowParked } from "../lib/parked.ts";
import { BusAlert } from "../components/GetOffAlert.tsx";
import LineLayer from "../components/LineLayer.tsx";
import LineStops, { isUrban } from "../components/LineStops.tsx";
import { isSubStop } from "../../shared/types.ts";
import MapShortcuts from "../components/MapShortcuts.tsx";
import { bikeIcon, joinedBikeIcon, stopsByStation, tooClose } from "../lib/mapIcons.ts";
import Panel from "../components/Panel.tsx";
import { go, href } from "../lib/route.ts";
import ShareTrip from "../components/ShareTrip.tsx";
import StationDetail, { OfflineStation } from "../components/StationDetail.tsx";
import StopDetail from "../components/StopDetail.tsx";
import TripDetail from "../components/TripDetail.tsx";
import TripProof from "../components/TripProof.tsx";
import TripLayer from "../components/TripLayer.tsx";
import { useTrips } from "../lib/trips.ts";
import TripSearch from "../components/TripSearch.tsx";
import { bikesText, calm, type Colors, FavoriteButton, Icon, LineBadge, LiveMark, Neighbour, primary, secondary, Updated } from "../components/ui.tsx";

export const OSM = {
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
};

// Le réseau urbain entier.
const HOME = { center: [47.638, 6.86] as [number, number], zoom: 13 };
// Cadrage et calques gardés d'une visite de la carte à l'autre : on la retrouve comme on l'a laissée.
const saved = { ...HOME, layers: { bus: true, sub: false, bikes: true }, returning: false };
type Layer = keyof typeof saved.layers;

/** Marges de la zone que le panneau ne cache pas : il est à gauche sur grand écran, en bas sur téléphone. */
function margins(map: L.Map) {
  const wide = matchMedia("(min-width: 768px)").matches;
  return {
    topLeft: L.point(wide ? 440 : 40, wide ? 60 : 130),
    bottomRight: L.point(60, wide ? 60 : map.getSize().y * 0.55 + 20),
  };
}

/**
 * Mémorise le cadrage, et amène `points` à l'écran quand la sélection (`target`) change, hors de la zone cachée par le panneau.
 * Garde ensuite le bus `follow` au centre de cette zone, jusqu'à ce que l'utilisateur déplace la carte (zoomer ne compte pas).
 * `recenter` reçoit de quoi revenir à la sélection et reprendre le suivi, ou revoir tout le réseau si rien n'est choisi.
 * Chaque demande `asked` amène la position de l'appareil (`here`) à l'écran, dès qu'elle est connue, et arrête le suivi.
 */
function Camera({ target, points, follow, here, asked, recenter, onZoom }: {
  here: Coords | null; asked: number; target: string; points: [number, number][]; follow: string | undefined; recenter: RefObject<() => void>; onZoom: (z: number) => void;
}) {
  const map = useMap();
  const following = useRef(false);
  const zooming = useRef(false);
  useMapEvents({
    dragstart: () => { following.current = false; },
    keydown: (e) => { if (e.originalEvent.key.startsWith("Arrow")) following.current = false; },
    zoomstart: () => { zooming.current = true; },
    moveend: () => { const c = map.getCenter(); saved.center = [c.lat, c.lng]; saved.zoom = map.getZoom(); },
    zoomend: () => { zooming.current = false; onZoom(map.getZoom()); },
  });
  // Les bandeaux sous la page (trajet suivi, mise à jour) changent la hauteur de la carte ; Leaflet ne suit que la fenêtre.
  useEffect(() => {
    const o = new ResizeObserver(() => map.invalidateSize());
    o.observe(map.getContainer());
    return () => o.disconnect();
  }, [map]);
  const ready = points.length > 0;
  const frame = () => {
    const { topLeft, bottomRight } = margins(map);
    if (!ready) map.setView(HOME.center, HOME.zoom, { animate: !calm() });
    else map.fitBounds(L.latLngBounds(points), {
      paddingTopLeft: topLeft, paddingBottomRight: bottomRight, animate: !calm(),
      maxZoom: points.length > 1 ? 16 : Math.max(15, map.getZoom()),
    });
  };
  useEffect(() => { recenter.current = () => { following.current = true; frame(); }; });
  useEffect(() => {
    if (!ready) return;
    const { topLeft, bottomRight } = margins(map);
    const visible = L.bounds(topLeft, map.getSize().subtract(bottomRight));
    if (map.getZoom() >= 14 && points.every((p) => visible.contains(map.latLngToContainerPoint(p)))) return;
    frame();
  }, [map, target, ready]); // pas `points` : la carte ne doit pas bouger à chaque relevé de position
  const answered = useRef(0);
  useEffect(() => {
    if (!here || answered.current === asked) return;
    answered.current = asked;
    following.current = false;
    const at: [number, number] = [here.latitude, here.longitude], zoom = Math.max(15, map.getZoom());
    if (!target) return void map.setView(at, zoom, { animate: !calm() });
    const { topLeft, bottomRight } = margins(map);
    map.fitBounds(L.latLngBounds([at]), { paddingTopLeft: topLeft, paddingBottomRight: bottomRight, animate: !calm(), maxZoom: zoom });
  }, [map, here, asked]); // pas `target` : une demande ne déplace la carte qu'une fois
  useEffect(() => {
    if (!follow) return;
    following.current = true;
    const id = setInterval(() => {
      const at = shownAt(follow);
      if (!following.current || zooming.current || !at) return;
      const { topLeft, bottomRight } = margins(map);
      const center = L.bounds(topLeft, map.getSize().subtract(bottomRight)).getCenter();
      // Glissement régulier d'une seconde, jusqu'au suivant : la carte avance avec le bus, sans à-coups.
      map.panBy(map.latLngToContainerPoint(at).subtract(center), { animate: calm() ? false : undefined, duration: 1, easeLinearity: 1 });
    }, 1000);
    return () => clearInterval(id);
  }, [map, follow]);
  return null;
}

function BusDetail({ bus, lines, colors }: { bus: Bus; lines: Line[]; colors: Colors }) {
  const { data, at, error, line, next, reload } = useBusNext(bus.pupitre, lines);
  const now = useNow();
  const when = (e: { eta_at: string } | null) => {
    if (!e) return "Inconnu";
    const min = minutesTo(Date.parse(e.eta_at), now);
    return min === 0 ? "À l'approche" : `${min} min`;
  };
  return (
    <div className="space-y-4">
      <LineAlertHint ligne={bus.ligne} />
      <Updated at={at} />
      {error && <p className="text-vide" role="alert">Prochain arrêt indisponible. Nouvel essai dans 15 s.</p>}
      {!data && !error && <p className="text-ardoise" role="status">Recherche du prochain arrêt…</p>}
      {data && !next && <p className="text-ardoise">{bus.parked ? "Ce bus est garé au dépôt." : "Prochain arrêt inconnu : le bus est hors de son tracé ou au terminus."}</p>}
      {next && (
        <>
          <p>
            <span className="block text-sm text-ardoise">Prochain arrêt</span>
            <span className="font-display text-2xl font-bold">{next.stop.nom}</span>
          </p>
          <dl className="grid grid-cols-2 gap-2">
            {([["Notre estimation", next.model, true], ["Annonce Optymo", next.optymo, false]] as const).map(([k, e, ours]) => (
              <div key={k} className="rounded-md bg-brume px-3 py-2">
                <dt className="text-sm text-ardoise">{k}</dt>
                <dd className="flex flex-wrap items-center gap-x-2 font-display text-xl font-bold">
                  {when(e)}{ours && e && <LiveMark confidence={next.model?.confidence} className="font-sans" />}
                </dd>
              </div>
            ))}
          </dl>
          {next.model?.from_optymo && <p className="text-sm text-ardoise">Bus à l'arrêt : l'estimation suit l'horaire d'Optymo.</p>}
          <a className={`${secondary} w-full`} href={href("carte", "arret", next.stop.code, bus.pupitre)}>Tous les bus à cet arrêt</a>
        </>
      )}
      {next && line && <PlaceReport pupitre={bus.pupitre} line={line} place={data!.place!} next={next.rank} reload={reload} />}
      {next && line && isUrban(line) && <BusAlert bus={bus.pupitre} stops={data!.ahead.filter((s) => s.rank > 0 && s.rank >= next.rank).map((s) => s.stop)} />}
      {line?.complete && <LineStops line={line} colors={colors} bus={bus.pupitre} place={data!.place!} link={(c) => href("carte", "arret", c, bus.pupitre)} />}
      <p className="text-sm text-ardoise">Véhicule {bus.pupitre}, {bus.estimated ? "position estimée depuis le relevé GPS" : "position"} de {time(bus.horodate)}.</p>
    </div>
  );
}

export default function MapView({ lines, colors, parts }: { lines: Line[]; colors: Colors; parts: string[] }) {
  const [kind, id, followed] = parts;
  const stopCode = kind === "arret" ? id ?? null : null;
  const { data: allBuses, at: busesAt, error } = usePoll<Bus[]>("/api/bus", 15_000);
  const { data: service } = usePoll<Service>("/api/service", 60_000);
  const showParked = useShowParked();
  const { data: stops } = useStops();
  const { data: bikes, last: oldBikes } = useBikes();
  const arrivals: Arrivals = useArrivals(stopCode);
  const fav = useFavorites();
  const [layers, setLayers] = useState(saved.layers);
  const [returning, setReturning] = useState(saved.returning); // les stations montrent leurs places plutôt que leurs vélos
  const [zoom, setZoom] = useState(saved.zoom);
  const [searching, setSearching] = useState(false);
  const recenter = useRef(() => {});
  const { here, asked, error: hereError, ask } = useHere();
  const trips = useTrips(kind === "trajet" ? parts.slice(1) : null);
  const { trip, paths } = trips;
  const toggle = (k: Layer) => setLayers((l) => (saved.layers = { ...l, [k]: !l[k] }));

  // Lignes urbaines : tracés "UN…" chez Optymo. Le reste est suburbain ("SN…", ou la 84, sans tracé).
  const urban = new Set(lines.filter(isUrban).map((l) => l.ligne));
  const stop = stops?.find((s) => s.code === stopCode);
  const station = kind === "velo" ? bikes?.find((s) => s.code === id) : undefined;
  const place = stop ?? station;
  const busId = kind === "bus" ? id : kind === "arret" ? followed : undefined;
  // Garé au dépôt : masqué (page Compte), sauf le bus choisi.
  const buses = allBuses?.filter((b) => !b.parked || showParked || b.pupitre === busId);
  const bus = busId ? buses?.find((b) => b.pupitre === busId) : undefined;

  const nextTo = useMemo(() => stopsByStation((stops ?? []).filter((s) => !isSubStop(s.code)), bikes ?? []), [stops, bikes]);
  const stationOfStop = stop && bikes?.find((b) => nextTo.get(b.code)?.stop === stop);

  // Une sélection met ses bus et ses lignes en avant, le reste s'efface : les bus attendus à l'arrêt, le bus suivi, ou ceux du
  // trajet choisi, dont le tracé est dessiné à part (`TripLayer`).
  const rides = trip?.legs.flatMap((l) => (l.kind === "bus" ? [l] : [])) ?? [];
  const served = trip && new Set(rides.flatMap((l) => l.stops.map((s) => s.code)));
  const docks = new Set(trip?.legs.flatMap((l) => (l.kind === "bike" ? [l.from.code, l.to.code] : [])));
  const coming = new Set(trip ? rides.flatMap((l) => l.pupitre ?? []) : bus ? [bus.pupitre] : arrivals.rows.flatMap((r) => (r.ours ? [r.ours.pupitre] : [])));
  const lignes = new Set(bus ? [bus.ligne] : arrivals.rows.map((r) => r.ligne));
  const focused = trip !== null || bus !== undefined || (stop !== undefined && arrivals.rows.length > 0);
  const points = trip ? trip.legs.flatMap((l) => paths[l.path])
    : [stop, station, bus?.estimated ?? bus].flatMap((x): [number, number][] => (x ? [[x.lat, x.lng]] : []));
  // Un bus suivi vers un arrêt : attendre d'avoir les deux points avant de cadrer.
  const waiting = (stopCode && !stop) || (kind === "arret" && followed && !buses);

  const inSub = (ligne: string) => lines.length > 0 && !urban.has(ligne);
  const shownLines = lines.filter((l) => (focused && lignes.has(l.ligne)) || layers.sub || !inSub(l.ligne));
  const shownBuses = (buses ?? []).filter((b) => coming.has(b.pupitre) || (layers.bus && (layers.sub || !inSub(b.ligne))));
  // Arrêts suburbains : avec leur calque, ou s'ils servent à ce qui est affiché (ligne en avant, trajet, choix, favori).
  const onFront = new Set(focused ? lines.filter((l) => lignes.has(l.ligne)).flatMap((l) => l.stops.map((s) => s.code)) : []);
  const shownStops = stops?.filter(({ code }) => !isSubStop(code) || layers.sub || code === stopCode || onFront.has(code) || served?.has(code) || fav.stops.includes(code));
  const nSub = buses?.filter((b) => inSub(b.ligne)).length ?? 0;

  const down = [service?.urb === "panne" && "urbains", layers.sub && service?.sub === "panne" && "suburbains"].filter(Boolean);
  const notice = error !== null ? "Position des bus indisponible. Nouvel essai dans 15 s."
    : down.length ? `Optymo n'envoie plus la position des bus ${down.join(" et ")} : ils peuvent rouler sans apparaître ici.`
    : service?.urb === "arret" && service.sub === "arret" && buses?.length === 0 ? "Aucun bus prévu à cette heure." : null;

  const layerButton = (k: Layer, label: string, n: number | undefined) => (
    <button type="button" aria-pressed={layers[k]} onClick={() => toggle(k)}
      className="flex min-h-11 items-center gap-2 px-3 font-semibold text-ardoise -outline-offset-2 hover:bg-azur-50 aria-pressed:text-encre">
      <span className={`grid size-5 place-items-center rounded border-2 ${layers[k] ? "border-azur-600 bg-azur-600 text-white" : "border-ardoise"}`}>
        {layers[k] && <Icon name="check" className="size-3.5" />}
      </span>
      {label}{n !== undefined && <span className="font-normal text-ardoise tabular-nums">{n}</span>}
    </button>
  );

  return (
    <div className="relative h-full overflow-hidden">
      <MapContainer center={saved.center} zoom={saved.zoom} className="isolate h-full" zoomControl={false}>
        <TileLayer {...OSM} />
        <ZoomControl position="topright" zoomInTitle="Zoomer" zoomOutTitle="Dézoomer" />
        <Camera target={waiting ? "" : parts.join("/")} points={waiting ? [] : points} follow={kind === "bus" ? id : undefined} here={here} asked={asked} recenter={recenter} onZoom={setZoom} />
        <LineLayer lines={shownLines} colors={colors} front={focused ? lignes : null} width={focused ? 4.5 : 3.5} />
        {/* De bas en haut, quel que soit l'ordre de chargement : tracés (calque 400), bus, arrêts et leurs vélos. */}
        <Pane name="trajet" style={{ zIndex: 420 }} />
        {/* Après son calque : un trajet déjà ouvert se dessine dès l'affichage. Clé : ses tracés s'empilent dans l'ordre de création. */}
        {trip && <TripLayer key={trip.id} trip={trip} paths={paths} colors={colors} />}
        <Pane name="bus" style={{ zIndex: 430 }} />
        <Pane name="velos-joints" style={{ zIndex: 440 }} />
        <Pane name="arrets" style={{ zIndex: 450 }}>
          {shownStops?.map((s) => {
            const on = s.code === stopCode;
            const isFav = fav.stops.includes(s.code);
            const opacity = served && !served.has(s.code) ? 0.25 : 1;
            return (
              <CircleMarker key={s.code} center={[s.lat, s.lng]} radius={on ? 10 : (zoom >= 15 ? 7 : zoom >= 14 ? 5.5 : 4) + (isFav ? 2 : 0)}
                pathOptions={{ color: "var(--color-encre)", weight: on ? 5 : 1.5, fillColor: isFav ? "var(--color-or)" : "var(--color-surface)", opacity, fillOpacity: opacity }}
                eventHandlers={{ click: () => go("carte", "arret", s.code) }}>
                {/* Clé : Leaflet ne sait pas rendre permanente une étiquette déjà créée. */}
                <Tooltip key={String(on)} pane="tooltipPane" className="nom" direction="top" offset={[0, on ? -12 : -6]} permanent={on}>{s.nom}</Tooltip>
              </CircleMarker>
            );
          })}
        </Pane>
        {bikes?.filter((s) => layers.bikes || s === station || docks.has(s.code)).map((s) => {
          const near = nextTo.get(s.code);
          const joined = near && tooClose(near.m, s.lat, zoom) ? near.stop : null;
          const at = joined ?? s;
          const dim = focused && !(joined && joined === stop) && !docks.has(s.code);
          const classes = `${s === station ? "choisi" : dim ? "efface" : ""} ${fav.bikes.includes(s.code) ? "favori" : ""} ${zoom < 14 ? "petit" : ""}`;
          return (
            // Clé : Leaflet ne change pas un repère de calque, ni son titre.
            <Marker key={s.code + (joined ? "+" : "") + (returning ? "r" : "")} position={[at.lat, at.lng]} pane={joined ? "velos-joints" : "markerPane"}
              title={`${returning ? "Places à la station" : "Station"} vélo ${s.nom}${near ? `, à côté de l'arrêt ${near.stop.nom}` : ""}`}
              zIndexOffset={s === station ? 900 : -500} icon={(joined ? joinedBikeIcon : bikeIcon)(s, classes, returning)}
              eventHandlers={{ click: () => go("carte", "velo", s.code) }} />
          );
        })}
        {shownBuses.map((b) => (
          <BusMarker key={b.pupitre} bus={b} lines={lines} colors={colors} pane="bus" title={`Ligne ${b.ligne} vers ${b.course}`}
            zIndexOffset={coming.has(b.pupitre) ? 1000 : 0}
            state={b === bus ? "suivi" : focused && !coming.has(b.pupitre) ? "efface" : ""}
            eventHandlers={{ click: () => go("carte", "bus", b.pupitre) }} />
        ))}
        {/* Au-dessus de tout, sans prendre les clics ; le cercle de précision reste sous le réseau. */}
        <Pane name="moi" style={{ zIndex: 610 }} />
        {here && (
          <>
            <Circle center={[here.latitude, here.longitude]} radius={here.accuracy} interactive={false}
              pathOptions={{ color: "var(--color-azur-600)", weight: 1, opacity: 0.5, fillOpacity: 0.12 }} />
            <CircleMarker center={[here.latitude, here.longitude]} radius={8} pane="moi" interactive={false}
              pathOptions={{ color: "#fff", weight: 3, fillColor: "var(--color-azur-600)", fillOpacity: 1 }} />
          </>
        )}
      </MapContainer>

      {/* Sous les boutons de zoom ; sur téléphone, où ils sont masqués, sous la recherche. */}
      <div className="absolute top-16 right-3 z-20 flex gap-2 md:top-[5.5rem] md:right-2.5 md:flex-col">
        <button type="button" aria-label="Ma position" title="Ma position" onClick={ask}
          className="grid size-11 place-items-center rounded-md bg-surface shadow-flottant hover:bg-azur-50">
          <Icon name="position" className={`size-5 ${here ? "text-azur-700" : asked && !hereError ? "animate-pulse" : ""}`} />
        </button>
        <button type="button" aria-label="Recentrer la carte" title="Recentrer la carte" onClick={() => recenter.current()}
          className="grid size-11 place-items-center rounded-md bg-surface shadow-flottant hover:bg-azur-50">
          <Icon name="recentrer" />
        </button>
      </div>
      {/* Le vide à côté des raccourcis laisse passer les clics, vers la carte et le bouton de recentrage. */}
      <div className="pointer-events-none absolute inset-x-3 top-3 z-30 *:pointer-events-auto md:right-auto md:left-4 md:top-4 md:w-96">
        {kind === "trajet" ? <TripSearch trips={trips} stops={stops ?? []} bikes={bikes ?? []} colors={colors} />
          : <Finder stops={stops ?? []} bikes={bikes ?? []} goal={place ? { nom: place.nom, at: place } : null} onSearching={setSearching} />}
        {!searching && !kind && <MapShortcuts stops={stops ?? []} bikes={bikes ?? []} />}
        {/* À la suite, sans passer sous les boutons ; sur grand écran, à droite de la recherche, hors du panneau. */}
        {(notice || hereError) && (
          <div className="mt-2 mr-[6.75rem] w-fit space-y-2 *:rounded-md *:bg-surface *:px-4 *:py-2 *:shadow-flottant md:absolute md:top-0 md:left-full md:mt-0 md:mr-0 md:ml-4 md:w-64">
            {hereError && <p role="alert" className="text-vide">{hereError}</p>}
            {notice && <p role={error !== null ? "alert" : "status"} className={error !== null ? "text-vide" : ""}>{notice}</p>}
          </div>
        )}
      </div>

      {stop && (
        <Panel key={stop.code} title={stop.nom} action={<FavoriteButton kind="stops" code={stop.code} name={stop.nom} />}
          footer={<a className={`${secondary} w-full`} href={href("arrets", stop.code)}><Icon name="arrets" />Ouvrir la page de l'arrêt</a>}>
          {stationOfStop && (
            <div className="mb-4">
              <Neighbour icon="velos" to={href("carte", "velo", stationOfStop.code)} m={nextTo.get(stationOfStop.code)!.m}
                name={`Station vélo ${stationOfStop.nom}`}
                info={stationOfStop.available === null ? undefined : bikesText(stationOfStop.available)} />
            </div>
          )}
          <StopDetail code={stop.code} accessible={stop.accessible} arrivals={arrivals} lines={lines} colors={colors} bus={followed} onMap />
        </Panel>
      )}
      {station && (
        <Panel key={station.code} title={station.nom} badge={<Icon name="velos" className="size-6 text-ardoise" />}
          action={<FavoriteButton kind="bikes" code={station.code} name={station.nom} />}>
          {nextTo.has(station.code) && (
            <div className="mb-4">
              <Neighbour icon="arrets" to={href("carte", "arret", nextTo.get(station.code)!.stop.code)} m={nextTo.get(station.code)!.m}
                name={`Arrêt ${nextTo.get(station.code)!.stop.nom}`} />
            </div>
          )}
          {oldBikes ? <OfflineStation s={oldBikes.find((s) => s.code === station.code)!} />
            : <StationDetail key={station.code} s={station} all={bikes ?? []} to={(code) => href("carte", "velo", code)} />}
        </Panel>
      )}
      {trip && (
        <Panel key={trip.id} title={`${time(trip.start)} – ${time(trip.end)}`} action={<ShareTrip {...trips.share!} />}
          footer={(
            <div className="flex flex-wrap gap-2">
              {trips.following ? <button type="button" className={`${secondary} flex-1`} onClick={trips.unfollow}>Arrêter le suivi</button>
                : Date.parse(trip.end) > Date.now() && <button type="button" className={`${primary} flex-1`} onClick={trips.follow}>{native ? "Me prévenir et suivre" : "Suivre ce trajet"}</button>}
              <button type="button" className={`${secondary} flex-1`} disabled={trips.loading} onClick={trips.reload}>
                <Icon name="actualiser" />{trips.loading ? "Actualisation…" : "Actualiser"}
              </button>
            </div>
          )}>
          {trips.error && <p role="alert" className="mb-3 text-vide">{trips.error}</p>}
          {trips.old !== null && !trips.loading && (
            <p role="status" className="mb-3 rounded-md bg-brume px-3 py-2 text-sm">
              Heures calculées à {time(new Date(trips.old).toISOString())}. Ce trajet a commencé ou n'est plus proposé, elles ne changeront plus.
            </p>
          )}
          {trips.shared && trips.old === null && Date.parse(trip.start) < Date.now() && (
            <p role="status" className="mb-3 rounded-md bg-brume px-3 py-2 text-sm">
              {Date.parse(trip.end) < Date.now() ? "Ce trajet est terminé." : `Ce trajet a commencé à ${time(trip.start)}.`}
            </p>
          )}
          {trips.following && <TripProof proof={trips.proof} />}
          <TripDetail trip={trip} lines={lines} colors={colors} bikes={bikes ?? []} onRepeat={trips.repeat} />
        </Panel>
      )}
      {kind === "ici" && <Panel title="Je suis dans un bus"><FindBus colors={colors} /></Panel>}
      {kind === "bus" && bus && (
        <Panel key={bus.pupitre} title={bus.course} badge={<LineBadge ligne={bus.ligne} colors={colors} />}
          // Sans tracé (84), le serveur ne connaît pas la ligne : pas de favori.
          action={lines.some((l) => l.ligne === bus.ligne) && <FavoriteButton kind="lines" code={bus.ligne} name={`la ligne ${bus.ligne}`} />}>
          <BusDetail bus={bus} lines={lines} colors={colors} />
        </Panel>
      )}
      {((kind === "bus" && buses && !bus) || (stopCode && stops && !stop) || (kind === "velo" && bikes && !station)) && (
        <Panel title={kind === "bus" ? "Bus introuvable" : "Lieu introuvable"}>
          <p className="text-ardoise">{kind === "bus" ? "Ce bus n'est plus en service, ou n'envoie plus sa position." : "Cet arrêt ou cette station n'existe pas ou plus."}</p>
        </Panel>
      )}

      <div role="group" aria-label="Afficher sur la carte"
        className={`absolute bottom-7 left-3 z-10 flex flex-wrap overflow-hidden rounded-md bg-surface shadow-flottant md:right-4 md:left-auto ${kind ? "max-md:hidden" : ""}`}>
        {layerButton("bus", "Bus", buses ? buses.length - nSub : undefined)}
        {layerButton("sub", "Suburbain", buses ? nSub : undefined)}
        {layerButton("bikes", "Vélos", undefined)}
        {layers.bikes && (
          <div role="group" aria-label="Nombre affiché aux stations de vélos" className="flex w-0 min-w-full items-center gap-1 px-3 pb-1 text-sm">
            {[false, true].map((on) => (
              <button key={String(on)} type="button" aria-pressed={returning === on} onClick={() => setReturning(saved.returning = on)}
                className="min-h-11 flex-1 rounded-md px-2 font-semibold text-ardoise -outline-offset-2 hover:bg-azur-50 aria-pressed:bg-azur-100 aria-pressed:text-encre">
                {on ? "Places pour en rendre" : "Vélos à prendre"}
              </button>
            ))}
          </div>
        )}
        <Updated at={busesAt} className="w-0 min-w-full px-3 pb-1.5" />
      </div>
    </div>
  );
}
