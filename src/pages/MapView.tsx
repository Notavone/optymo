import L from "leaflet";
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { CircleMarker, MapContainer, Marker, Pane, TileLayer, Tooltip, useMap, useMapEvents, ZoomControl } from "react-leaflet";
import { type Arrivals, minutesTo, useArrivals } from "../lib/arrivals.ts";
import { type BikeStation, type Bus, type Line, type Next, nextUrl, norm, type Stop, time, useNow, usePoll } from "../lib/api.ts";
import BusMarker, { shownAt, useShownAlong } from "../components/BusMarker.tsx";
import FindBus from "../components/FindBus.tsx";
import { useFavorites } from "../lib/favorites.ts";
import LineLayer from "../components/LineLayer.tsx";
import LineStops, { isUrban } from "../components/LineStops.tsx";
import { bikeIcon, joinedBikeIcon, stopsByStation, tooClose } from "../lib/mapIcons.ts";
import { go, href } from "../lib/route.ts";
import StationDetail from "../components/StationDetail.tsx";
import StopDetail from "../components/StopDetail.tsx";
import { calm, type Colors, FavoriteButton, Icon, LineBadge, SearchField, secondary, Star, Updated } from "../components/ui.tsx";

export const OSM = {
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
};

// Le réseau urbain entier.
const HOME = { center: [47.638, 6.86] as [number, number], zoom: 13 };
// Cadrage et calques gardés d'une visite de la carte à l'autre : on la retrouve comme on l'a laissée.
const saved = { ...HOME, layers: { bus: true, sub: false, bikes: true } };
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
 */
function Camera({ target, points, follow, recenter, onZoom }: {
  target: string; points: [number, number][]; follow: string | undefined; recenter: RefObject<() => void>; onZoom: (z: number) => void;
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
  const { data, at, error } = usePoll<Next>(nextUrl(bus.pupitre), 15_000);
  const line = lines.find((l) => l.shape_id === data?.place?.shape_id);
  const along = useShownAlong()(bus.pupitre, line?.shape_id ?? "");
  // Le premier arrêt que le bus de la carte n'a pas encore passé, sans attendre le relevé GPS suivant.
  const next = data?.ahead.find(({ rank }) => along === undefined || !(line!.stops[rank]?.along < along));
  const now = useNow();
  const when = (e: { eta_at: string } | null) => {
    if (!e) return "Inconnu";
    const min = minutesTo(Date.parse(e.eta_at), now);
    return min === 0 ? "À l'approche" : `${min} min`;
  };
  return (
    <div className="space-y-4">
      <Updated at={at} />
      {error && <p className="text-vide" role="alert">Prochain arrêt indisponible. Nouvel essai dans 15 s.</p>}
      {!data && !error && <p className="text-ardoise" role="status">Recherche du prochain arrêt…</p>}
      {data && !next && <p className="text-ardoise">Prochain arrêt inconnu : le bus est hors de son tracé ou au terminus.</p>}
      {next && (
        <>
          <p>
            <span className="block text-sm text-ardoise">Prochain arrêt</span>
            <span className="font-display text-2xl font-bold">{next.stop.nom}</span>
          </p>
          <dl className="grid grid-cols-2 gap-2">
            {[["Notre estimation", when(next.model)], ["Annonce Optymo", when(next.optymo)]].map(([k, v]) => (
              <div key={k} className="rounded-md bg-brume px-3 py-2">
                <dt className="text-sm text-ardoise">{k}</dt>
                <dd className="font-display text-xl font-bold">{v}</dd>
              </div>
            ))}
          </dl>
          {next.model?.from_optymo && <p className="text-sm text-ardoise">Bus à l'arrêt : l'estimation suit l'horaire d'Optymo.</p>}
          <a className={`${secondary} w-full`} href={href("carte", "arret", next.stop.code, bus.pupitre)}>Tous les bus à cet arrêt</a>
        </>
      )}
      {line && isUrban(line) && <LineStops line={line} colors={colors} bus={bus.pupitre} place={data!.place!} link={(c) => href("carte", "arret", c, bus.pupitre)} />}
      <p className="text-sm text-ardoise">Véhicule {bus.pupitre}, {bus.estimated ? "position estimée depuis le relevé GPS" : "position"} de {time(bus.horodate)}.</p>
    </div>
  );
}

/** Panneau de la sélection : à gauche sur grand écran, feuille en bas sur téléphone. */
function Panel({ title, badge, action, footer, children }: {
  title: string; badge?: ReactNode; action?: ReactNode; footer?: ReactNode; children: ReactNode;
}) {
  return (
    <section aria-label={title}
      className="absolute inset-x-0 bottom-0 z-20 flex max-h-[55%] flex-col rounded-t-xl bg-white shadow-flottant md:inset-x-auto md:top-20 md:bottom-auto md:left-4 md:max-h-[calc(100%-6rem)] md:w-96 md:rounded-lg">
      <header className="flex items-center gap-2 border-b border-trait py-2 pr-2 pl-4">
        {badge}
        <h2 className="min-w-0 flex-1 text-2xl leading-tight">{title}</h2>
        {action}
        <a href={href("carte")} aria-label="Fermer" title="Fermer" className="grid size-11 place-items-center rounded-md hover:bg-azur-50"><Icon name="close" /></a>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
      {footer && <footer className="border-t border-trait p-3">{footer}</footer>}
    </section>
  );
}

/** Lien entre un arrêt et la station vélo d'à côté. */
function Neighbour({ icon, to, name, m, info }: { icon: "velos" | "arrets"; to: string; name: string; m: number; info?: string }) {
  return (
    <a href={to} className="mb-4 flex min-h-11 items-center gap-3 rounded-md bg-brume px-3 py-2 hover:bg-azur-50">
      <Icon name={icon} className="size-5 text-ardoise" />
      <span className="min-w-0 flex-1">
        <span className="block leading-tight font-semibold">{name}</span>
        <span className="text-sm text-ardoise">à {Math.max(5, Math.round(m / 5) * 5)} m</span>
      </span>
      {info && <b className="font-display text-lg font-bold">{info}</b>}
    </a>
  );
}

/** Recherche d'un arrêt ou d'une station et, si rien n'est choisi (`shortcuts`), « Je suis dans un bus » et les favoris. */
function Finder({ stops, bikes, shortcuts, error }: { stops: Stop[]; bikes: BikeStation[]; shortcuts: boolean; error: boolean }) {
  const [q, setQ] = useState("");
  const fav = useFavorites();
  const n = norm(q.trim());
  const found = !n ? [] : [
    ...stops.map((s) => ({ kind: "arret", code: s.code, nom: s.nom, info: "Arrêt de bus" })),
    ...bikes.map((s) => ({ kind: "velo", code: s.code, nom: s.nom, info: s.available === null ? "Station vélo" : `Station vélo, ${s.available} disponibles` })),
  ].filter((x) => norm(x.nom).includes(n))
    .sort((a, b) => Number(norm(b.nom).startsWith(n)) - Number(norm(a.nom).startsWith(n)))
    .slice(0, 8);
  const chip = "flex min-h-11 shrink-0 items-center gap-1.5 rounded-md bg-white px-3 font-semibold shadow-flottant hover:bg-azur-50";
  const favStops = fav.stops.flatMap((c) => stops.find((s) => s.code === c) ?? []);
  const favBikes = fav.bikes.flatMap((c) => bikes.find((s) => s.code === c) ?? []);
  return (
    // Le vide à côté des raccourcis laisse passer les clics, vers la carte et le bouton de recentrage.
    <div className="pointer-events-none absolute inset-x-3 top-3 z-30 *:pointer-events-auto md:right-auto md:left-4 md:top-4 md:w-96">
      <div className="rounded-md shadow-flottant">
        <SearchField value={q} onChange={setQ} label="Rechercher un arrêt ou une station vélo" placeholder="Arrêt ou station vélo"
          onEnter={() => { if (found[0]) { go("carte", found[0].kind, found[0].code); setQ(""); } }} />
      </div>
      {n && (
        <ul className="mt-1 overflow-hidden rounded-md bg-white shadow-flottant">
          {found.length === 0 && <li className="p-3 text-ardoise">Aucun arrêt ni station à ce nom.</li>}
          {found.map((x) => (
            <li key={x.kind + x.code}>
              <a href={href("carte", x.kind, x.code)} onClick={() => setQ("")}
                className="flex min-h-11 items-center gap-3 px-3 py-1.5 -outline-offset-2 hover:bg-azur-50">
                <Icon name={x.kind === "arret" ? "arrets" : "velos"} className="size-5 text-ardoise" />
                <span><span className="block leading-tight font-semibold">{x.nom}</span><span className="text-sm text-ardoise">{x.info}</span></span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {!n && shortcuts && <a className={`${chip} mt-2 w-fit`} href={href("carte", "ici")}><Icon name="bus" className="size-5 text-ardoise" />Je suis dans un bus</a>}
      {!n && shortcuts && favStops.length + favBikes.length > 0 && (
        <nav aria-label="Favoris" className="mt-2 flex gap-2 overflow-x-auto pb-4 [scrollbar-width:none] md:flex-wrap">
          {favStops.map((s) => <a key={s.code} className={chip} href={href("carte", "arret", s.code)}><Star on className="size-4" />{s.nom}</a>)}
          {favBikes.map((s) => (
            <a key={s.code} className={chip} href={href("carte", "velo", s.code)}>
              <Star on className="size-4" />{s.nom}
              <span className="flex items-center gap-1 text-sm text-ardoise"><Icon name="velos" className="size-4" />{s.available ?? "?"}</span>
            </a>
          ))}
        </nav>
      )}
      {/* À la suite, sans passer sous le bouton de recentrage ; sur grand écran, à droite de la recherche, hors du panneau. */}
      {error && (
        <p role="alert" className="mt-2 mr-14 w-fit rounded-md bg-white px-4 py-2 text-vide shadow-flottant md:absolute md:top-0 md:left-full md:mt-0 md:mr-0 md:ml-4 md:w-64">
          Position des bus indisponible. Nouvel essai dans 15 s.
        </p>
      )}
    </div>
  );
}

export default function MapView({ lines, colors, parts }: { lines: Line[]; colors: Colors; parts: string[] }) {
  const [kind, id, followed] = parts;
  const stopCode = kind === "arret" ? id ?? null : null;
  const { data: buses, at: busesAt, error } = usePoll<Bus[]>("/api/bus", 15_000);
  const { data: stops } = usePoll<Stop[]>("/api/stops");
  const { data: bikes } = usePoll<BikeStation[]>("/api/bikes", 60_000);
  const arrivals: Arrivals = useArrivals(stopCode);
  const fav = useFavorites();
  const [layers, setLayers] = useState(saved.layers);
  const [zoom, setZoom] = useState(saved.zoom);
  const recenter = useRef(() => {});
  const toggle = (k: Layer) => setLayers((l) => (saved.layers = { ...l, [k]: !l[k] }));

  // Lignes urbaines : tracés "UN…" chez Optymo. Le reste est suburbain ("SN…", ou la 84, sans tracé).
  const urban = new Set(lines.filter(isUrban).map((l) => l.ligne));
  const stop = stops?.find((s) => s.code === stopCode);
  const station = kind === "velo" ? bikes?.find((s) => s.code === id) : undefined;
  const busId = kind === "bus" ? id : followed;
  const bus = busId ? buses?.find((b) => b.pupitre === busId) : undefined;

  const nextTo = useMemo(() => stopsByStation(stops ?? [], bikes ?? []), [stops, bikes]);
  const stationOfStop = stop && bikes?.find((b) => nextTo.get(b.code)?.stop === stop);

  // Une sélection met ses bus et ses lignes en avant, le reste s'efface : les bus attendus à l'arrêt, ou le bus suivi.
  const coming = new Set(bus ? [bus.pupitre] : arrivals.rows.flatMap((r) => (r.ours ? [r.ours.pupitre] : [])));
  const lignes = new Set(bus ? [bus.ligne] : arrivals.rows.map((r) => r.ligne));
  const focused = bus !== undefined || (stop !== undefined && arrivals.rows.length > 0);
  const points = [stop, station, bus?.estimated ?? bus].flatMap((x): [number, number][] => (x ? [[x.lat, x.lng]] : []));
  // Un bus suivi vers un arrêt : attendre d'avoir les deux points avant de cadrer.
  const waiting = (stopCode && !stop) || (followed && !buses);

  const inSub = (ligne: string) => lines.length > 0 && !urban.has(ligne);
  const shownLines = lines.filter((l) => (focused && lignes.has(l.ligne)) || layers.sub || !inSub(l.ligne));
  const shownBuses = (buses ?? []).filter((b) => coming.has(b.pupitre) || (layers.bus && (layers.sub || !inSub(b.ligne))));
  const nSub = buses?.filter((b) => inSub(b.ligne)).length ?? 0;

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
        <Camera target={waiting ? "" : parts.join("/")} points={waiting ? [] : points} follow={kind === "bus" ? id : undefined} recenter={recenter} onZoom={setZoom} />
        <LineLayer lines={shownLines} colors={colors} front={focused ? lignes : null} width={focused ? 4.5 : 3.5} />
        {/* De bas en haut, quel que soit l'ordre de chargement : tracés (calque 400), bus, arrêts et leurs vélos. */}
        <Pane name="bus" style={{ zIndex: 430 }} />
        <Pane name="velos-joints" style={{ zIndex: 440 }} />
        <Pane name="arrets" style={{ zIndex: 450 }}>
          {stops?.map((s) => {
            const on = s.code === stopCode;
            const isFav = fav.stops.includes(s.code);
            return (
              <CircleMarker key={s.code} center={[s.lat, s.lng]} radius={on ? 10 : (zoom >= 15 ? 7 : zoom >= 14 ? 5.5 : 4) + (isFav ? 2 : 0)}
                pathOptions={{ color: "#15233b", weight: on ? 5 : 1.5, fillColor: isFav ? "#f5b921" : "#fff", fillOpacity: 1 }}
                eventHandlers={{ click: () => go("carte", "arret", s.code) }}>
                {/* Clé : Leaflet ne sait pas rendre permanente une étiquette déjà créée. */}
                <Tooltip key={String(on)} pane="tooltipPane" className="nom" direction="top" offset={[0, on ? -12 : -6]} permanent={on}>{s.nom}</Tooltip>
              </CircleMarker>
            );
          })}
        </Pane>
        {bikes?.filter((s) => layers.bikes || s === station).map((s) => {
          const near = nextTo.get(s.code);
          const joined = near && tooClose(near.m, s.lat, zoom) ? near.stop : null;
          const at = joined ?? s;
          const dim = focused && !(joined && joined === stop);
          const classes = `${s === station ? "choisi" : dim ? "efface" : ""} ${fav.bikes.includes(s.code) ? "favori" : ""} ${zoom < 14 ? "petit" : ""}`;
          return (
            // Clé : Leaflet ne change pas un repère de calque.
            <Marker key={s.code + (joined ? "+" : "")} position={[at.lat, at.lng]} pane={joined ? "velos-joints" : "markerPane"}
              title={`Station vélo ${s.nom}${near ? `, à côté de l'arrêt ${near.stop.nom}` : ""}`}
              zIndexOffset={s === station ? 900 : -500} icon={(joined ? joinedBikeIcon : bikeIcon)(s, classes)}
              eventHandlers={{ click: () => go("carte", "velo", s.code) }} />
          );
        })}
        {shownBuses.map((b) => (
          <BusMarker key={b.pupitre} bus={b} lines={lines} colors={colors} pane="bus" title={`Ligne ${b.ligne} vers ${b.course}`}
            zIndexOffset={coming.has(b.pupitre) ? 1000 : 0}
            state={b === bus ? "suivi" : focused && !coming.has(b.pupitre) ? "efface" : ""}
            eventHandlers={{ click: () => go("carte", "bus", b.pupitre) }} />
        ))}
      </MapContainer>

      {/* Sous les boutons de zoom ; sur téléphone, où ils sont masqués, sous la recherche. */}
      <button type="button" aria-label="Recentrer la carte" title="Recentrer la carte" onClick={() => recenter.current()}
        className="absolute top-16 right-3 z-20 grid size-11 place-items-center rounded-md bg-white shadow-flottant hover:bg-azur-50 md:top-[5.5rem] md:right-2.5">
        <Icon name="recentrer" />
      </button>
      <Finder stops={stops ?? []} bikes={bikes ?? []} shortcuts={!kind} error={error !== null} />

      {stop && (
        <Panel key={stop.code} title={stop.nom} action={<FavoriteButton kind="stops" code={stop.code} name={stop.nom} />}
          footer={<a className={`${secondary} w-full`} href={href("arrets", stop.code)}><Icon name="arrets" />Ouvrir la page de l'arrêt</a>}>
          {stationOfStop && (
            <Neighbour icon="velos" to={href("carte", "velo", stationOfStop.code)} m={nextTo.get(stationOfStop.code)!.m}
              name={`Station vélo ${stationOfStop.nom}`}
              info={stationOfStop.available === null ? undefined : `${stationOfStop.available} vélo${stationOfStop.available > 1 ? "s" : ""}`} />
          )}
          <StopDetail code={stop.code} arrivals={arrivals} lines={lines} colors={colors} bus={followed} onMap />
        </Panel>
      )}
      {station && (
        <Panel key={station.code} title={station.nom} badge={<Icon name="velos" className="size-6 text-ardoise" />}
          action={<FavoriteButton kind="bikes" code={station.code} name={station.nom} />}
          footer={<a className={`${secondary} w-full`} href={href("velos", "signaler")}>Signaler un problème de vélo</a>}>
          {nextTo.has(station.code) && (
            <Neighbour icon="arrets" to={href("carte", "arret", nextTo.get(station.code)!.stop.code)} m={nextTo.get(station.code)!.m}
              name={`Arrêt ${nextTo.get(station.code)!.stop.nom}`} />
          )}
          <StationDetail s={station} />
        </Panel>
      )}
      {kind === "ici" && <Panel title="Je suis dans un bus"><FindBus colors={colors} /></Panel>}
      {kind === "bus" && bus && (
        <Panel key={bus.pupitre} title={bus.course} badge={<LineBadge ligne={bus.ligne} colors={colors} />}><BusDetail bus={bus} lines={lines} colors={colors} /></Panel>
      )}
      {((kind === "bus" && buses && !bus) || (stopCode && stops && !stop) || (kind === "velo" && bikes && !station)) && (
        <Panel title={kind === "bus" ? "Bus introuvable" : "Lieu introuvable"}>
          <p className="text-ardoise">{kind === "bus" ? "Ce bus n'a plus envoyé sa position depuis 10 minutes." : "Cet arrêt ou cette station n'existe pas ou plus."}</p>
        </Panel>
      )}

      <div role="group" aria-label="Afficher sur la carte"
        className={`absolute bottom-7 left-3 z-10 flex flex-wrap overflow-hidden rounded-md bg-white shadow-flottant md:right-4 md:left-auto ${kind ? "max-md:hidden" : ""}`}>
        {layerButton("bus", "Bus", buses ? buses.length - nSub : undefined)}
        {layerButton("sub", "Suburbain", buses ? nSub : undefined)}
        {layerButton("bikes", "Vélos", undefined)}
        <Updated at={busesAt} className="w-0 min-w-full px-3 pb-1.5" />
      </div>
    </div>
  );
}
