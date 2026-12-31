/// <reference lib="deno.worker" />
// Calcul des trajets (/api/trips) hors du thread principal, et à part de worker.ts : une recherche n'y attend pas la fin d'un
// entraînement. Garde en mémoire les rues, les horaires et les temps de marche entre arrêts.
import {
  cutPath,
  haversineDistance,
  measure,
  type Measured,
} from "../shared/geoUtils.ts";
import {
  type Expected,
  modesFor,
  type Trip,
  type TripAnswer,
  type TripLeg,
  type TripPoint,
  type TripQuery,
  type Unsure,
} from "../shared/trips.ts";
import { openDb } from "./db.ts";
import {
  type Access,
  findJourneys,
  idOf,
  type Journey,
  keyOf,
  keyStart,
  type Live,
  type Net,
  nextRun,
  type Place,
  type Problem,
  remake,
  type Run,
  runsBetween,
  type Timed,
  tripWindow,
  withLive,
} from "./journeys.ts";
import { readRelief, refreshRelief, reliefDate } from "./relief.ts";
import {
  downloadPaths,
  parseRoads,
  pathsOnDisk,
  refreshRoads,
  roadsOnDisk,
  type Way,
} from "./roadMatch.ts";
import {
  type Anchor,
  anchor,
  buildStreets,
  distances,
  type Mode,
  route,
  type Streets,
  verified,
} from "./streets.ts";
import {
  GTFS_FILE,
  gtfsPaths,
  serviceDays,
  type Timetable,
  unzip,
} from "./timetable.ts";

// Vitesse et montée réglées ensemble sur les durées de Google Maps (27 trajets dans Belfort, le 25/12/2026) ; en fauteuil,
// supposées comme à pied.
const SPEED = { foot: 4.4 / 3.6, wheel: 4.4 / 3.6, bike: 17 / 3.6 }; // m/s à plat
const CLIMB_S = { foot: 2.5, wheel: 2.5, bike: 2.5 }; // secondes de plus par mètre de montée
const TAKE_MS = 2 * 60_000; // décrocher un vélo Optymo
const DOCK_MS = 60_000; // et le raccrocher
const DETOUR = 1.3; // chemin réel / vol d'oiseau, quand les rues manquent

// En mètres équivalents à plat (streets.ts) : une montée de 100 m en vaut 300 à pied et 1 200 à vélo.
const TO_STOP_M = 2300; // marche maximale au départ et à l'arrivée
const TO_STATION_M = 1700;
const BETWEEN_M = 550; // et en cours de route
const RIDE_MIN_M = 300; // en deçà, prendre un vélo est plus long que marcher
const RIDE_MAX_M = 14_000;
const WALK_MAX_M = 5500; // à pied de bout en bout, sauf si c'est le seul mode demandé
const WALK_ONLY_MAX_M = 18_000;
const OWN_MAX_M = 41_000; // la plus grande : `street` s'en sert pour tous les modes

type Spot = TripPoint & Record<Mode, Anchor | null> & { verified: boolean }; // `verified` : voir streets.ts
type Station = Spot & { code: string; nom: string };
type Ready = {
  tt: Timetable;
  streets: Streets | null;
  stops: Spot[];
  stations: Station[];
  net: Net;
  wheelNet: Net; // en fauteuil
  paths: Map<string, Measured>; // tracé à dessiner, par `shape_id` (le nôtre), sinon par tracé du GTFS
};

const db = openDb();
let timetable: Timetable | null = null; // le dernier reçu
let ready: Ready | null = null;
let streets: { key: string; value: Streets } | null = null;

function spot(s: Streets | null, { lat, lng }: TripPoint): Spot {
  const at = (mode: Mode) => s && anchor(s, mode, { lat, lng });
  const wheel = at("wheel");
  return {
    lat,
    lng,
    foot: at("foot"),
    wheel,
    bike: at("bike"),
    verified: !!s && verified(s, { lat, lng }),
  };
}

/**
 * Mètres (équivalents à plat) de `from` à chaque lieu par les rues, à vol d'oiseau majoré si elles manquent ; null au-delà de
 * `max`. `backwards` : de chaque lieu à `from`.
 */
function metersTo(
  s: Streets | null,
  mode: Mode,
  from: Spot,
  to: Spot[],
  max: number,
  backwards = false,
) {
  const a = from[mode];
  const real = s && a
    ? distances(s, mode, a, to.map((x) => x[mode]), max, backwards)
    : [];
  return to.map((x, i) => {
    if (s && a && x[mode]) return real[i];
    const m = DETOUR * haversineDistance(from.lat, from.lng, x.lat, x.lng);
    return m <= max ? m : null;
  });
}
// Arrondie : des fractions de ms, additionnées dans un autre ordre, faisaient arriver un trajet trop tard d'un cheveu.
const ms = (mode: Mode, meters: number) =>
  Math.round(meters / SPEED[mode] * 1000);
/** [rang, durée] des lieux à moins de `max` m à pied ou en fauteuil ; `backwards` : pour en venir. */
const around = (
  s: Streets | null,
  from: Spot,
  to: Spot[],
  max: number,
  mode: Mode = "foot",
  backwards = false,
): [number, number][] =>
  metersTo(s, mode, from, to, max, backwards).flatMap((m, i) =>
    m === null ? [] : [[i, ms(mode, m)]]
  );
/**
 * Pareil, en cours de route : `Net` n'a qu'une durée pour l'aller et le retour.
 * shortcut: moyenne des deux sens, fausse de la moitié de la montée ; une durée par sens dans `Net` si des correspondances en pente
 * sont ratées.
 */
function nearby(s: Streets | null, a: Spot, to: Spot[], mode: Mode = "foot") {
  const back = metersTo(s, mode, a, to, BETWEEN_M, true);
  return metersTo(s, mode, a, to, BETWEEN_M).flatMap((
    m,
    i,
  ): [number, number][] =>
    m === null || back[i] === null ? [] : [[i, ms(mode, (m + back[i]) / 2)]]
  );
}

/** Rues sur le disque, relues si l'un des fichiers a changé. Sans les chemins, les rues seules ; sans les altitudes, à plat. */
async function loadStreets(): Promise<Streets | null> {
  const files = [roadsOnDisk, pathsOnDisk];
  const dates = await Promise.all(files.map((f) => f.modified()));
  if (dates[0] === null) return null;
  const key = [...dates, await reliefDate()].join();
  if (streets?.key === key) return streets.value;
  try {
    const ways: Way[] = [];
    for (const [i, f] of files.entries()) {
      if (dates[i] !== null) ways.push(...parseRoads(await f.read()));
    }
    const climb = (mode: Mode) => CLIMB_S[mode] * SPEED[mode];
    streets = {
      key,
      value: buildStreets(ways, await readRelief(), {
        foot: climb("foot"),
        wheel: climb("wheel"),
        bike: climb("bike"),
      }),
    };
  } catch (e) {
    console.error("rues des trajets :", (e as Error).message);
  }
  return streets?.value ?? null;
}

/** Horaires, rues et tracés à jour. Les recherches se servent des anciens pendant ce temps, et n'attendent ni Overpass ni l'IGN. */
export async function prepare(tt: Timetable) {
  timetable = tt;
  await build();
  const before = streets?.key;
  await refreshRoads(pathsOnDisk, downloadPaths, Date.now());
  await refreshRelief(Date.now());
  await loadStreets();
  if (streets?.key !== before) await build();
}

async function build() {
  const s = await loadStreets(), tt = timetable!;
  const stops = tt.stops.map((x) => spot(s, x));
  const stations = (db.prepare("SELECT code, nom, lat, lng FROM bike_stations")
    .all() as { code: string; nom: string; lat: number; lng: number }[])
    .map((x) => ({ ...spot(s, x), code: x.code, nom: x.nom.trim() }));

  const paths = new Map(
    (db.prepare("SELECT shape_id, path, display_path FROM lines").all() as {
      shape_id: string;
      path: string;
      display_path: string | null;
    }[]).map((
      l,
    ) => [l.shape_id, measure(JSON.parse(l.display_path ?? l.path))]),
  );
  const trips = [...tt.trips.values(), ...tt.blocks].flat();
  const unknown = new Set(
    trips.filter((x) => !paths.has(x.shape_id)).map((x) => x.trace),
  );
  try {
    // Services scolaires, prochaine période : Optymo ne publie que les tracés du jour.
    const text = (await unzip(await Deno.readFile(GTFS_FILE))).get(
      "shapes.txt",
    );
    for (const [id, path] of gtfsPaths(text ?? "", (id) => unknown.has(id))) {
      paths.set(id, measure(path));
    }
  } catch (e) { // la carte relie alors les arrêts par des lignes droites
    console.error("tracés du GTFS :", (e as Error).message);
  }

  const used = new Set<number>();
  for (const { seq } of trips) {
    for (let i = 0; i < seq.length; i += 3) used.add(seq[i]);
  }
  const between = (mode: Mode) =>
    stops.map((a, i) =>
      used.has(i)
        ? nearby(s, a, stops, mode).filter(([j]) => j !== i && used.has(j))
        : []
    );
  ready = {
    tt,
    streets: s,
    stops,
    stations,
    paths,
    net: {
      foot: between("foot"),
      docks: stations.map((a) =>
        nearby(s, a, stops).filter(([j]) => used.has(j))
      ),
      ride: stations.map((a) =>
        metersTo(s, "bike", a, stations, RIDE_MAX_M).map((m) =>
          m === null || m < RIDE_MIN_M
            ? Infinity
            : ms("bike", m) + TAKE_MS + DOCK_MS
        )
      ),
    },
    wheelNet: { foot: between("wheel"), docks: [], ride: [] },
  };
}

/**
 * Vélos par station : `counts` à `from`, puis tous les `step` ms. Prévision d'un modèle jusqu'à `nowFrom`, puis vélos
 * actuels, puis nombre habituel à partir de `usualFrom`.
 */
export type BikeTable = {
  from: number;
  step: number;
  nowFrom: number;
  stations: Map<
    string,
    {
      capacity: number | null;
      over: boolean; // elle accepte des vélos au-delà de ses places annoncées
      usualFrom: number;
      counts: (number | null)[];
    }
  >;
};

const iso = (t: number) => new Date(t).toISOString();
const round = ({ lat, lng }: { lat: number | string; lng: number | string }): [
  number,
  number,
] => [Number(Number(lat).toFixed(5)), Number(Number(lng).toFixed(5))];

/** Trajets de `q`. `live` : bus suivis en direct (main.ts). null tant que les horaires ne sont pas chargés. */
export function trips(
  q: TripQuery,
  live: Live[],
  bikes: BikeTable,
  now: number,
): TripAnswer | null {
  if (!ready) return null;
  const { tt, streets: s, stops, stations, net, wheelNet, paths } = ready;
  const modes = modesFor(q.modes, q.wheelchair), has = new Set(modes);
  const onFoot: Mode = q.wheelchair ? "wheel" : "foot";
  // « Partir à » une heure passée : maintenant.
  const at = q.arriveBy ? Date.parse(q.at) : Math.max(Date.parse(q.at), now);

  const codes = tt.stops.map((x) => x.code);
  const byTrip = new Map(live.map((l) => [`${l.id}|${l.midnight}`, l]));
  const span = tripWindow(at, q.arriveBy);
  // Un bus en retard peut encore passer après la fin prévue de sa course.
  const runsIn = ([from, until]: [number, number], past = false) =>
    runsBetween(tt, from - 3600_000, until, q.wheelchair).map((run) => {
      const l = byTrip.get(`${run.trip.id}|${run.midnight}`);
      return l ? withLive(run, l, codes, now, past) : run;
    });
  const runs = has.has("bus") ? runsIn(span) : [];

  const from = spot(s, q.from), to = spot(s, q.to);
  const access = (p: Spot, back: boolean): Access => ({
    stops: has.has("bus") ? around(s, p, stops, TO_STOP_M, onFoot, back) : [],
    stations: has.has("velo")
      ? around(s, p, stations, TO_STATION_M, "foot", back)
      : [],
  });
  const direct = (mode: Mode, max: number) => {
    const [m] = metersTo(s, mode, from, [to], max);
    return m === null ? null : ms(mode, m);
  };

  const count = (station: number, t: number): Expected => {
    const b = bikes.stations.get(stations[station].code);
    const i = Math.round((t - bikes.from) / bikes.step);
    const n = i < 0 // trajet partagé, déjà fait
      ? null
      : b?.counts[Math.min(b.counts.length - 1, i)];
    const at = bikes.from + i * bikes.step; // l'instant du nombre lu, pas `t` : sinon son étiquette pourrait être fausse
    const usual = !!b && at >= b.usualFrom;
    return {
      count: n === null || n === undefined ? null : Math.round(n),
      usual,
      ...(!usual && at >= bikes.nowFrom && { now: true }),
    };
  };
  const places = (station: number, t: number): Expected => {
    const { count: n, ...rest } = count(station, t);
    const { capacity } = bikes.stations.get(stations[station].code) ??
      { capacity: null };
    return {
      count: n === null || capacity === null ? null : Math.max(0, capacity - n),
      ...rest,
    };
  };

  const spotOf = (p: Place) =>
    p.kind === "from"
      ? from
      : p.kind === "to"
      ? to
      : p.kind === "stop"
      ? stops[p.i]
      : stations[p.i];
  const problem: Problem = {
    runs,
    net: q.wheelchair ? wheelNet : net,
    from: access(from, false),
    to: access(to, true),
    walk: direct(
      onFoot,
      modes.join() === "pied" ? WALK_ONLY_MAX_M : WALK_MAX_M,
    ),
    own: has.has("monvelo") ? direct("bike", OWN_MAX_M) : null,
    at,
    arriveBy: q.arriveBy,
    earliest: now,
    bus: has.has("bus"),
    velo: has.has("velo"),
    pied: has.has("pied"),
    maxBuses: q.maxTransfers + 1,
    bikes: (station, t) => count(station, t).count !== 0,
    places: (station, t) =>
      !!bikes.stations.get(stations[station].code)?.over ||
      places(station, t).count !== 0,
    wheelchair: q.wheelchair ? tt.stops.map((x) => x.accessible) : undefined,
    unverified: q.wheelchair ? (p) => !spotOf(p).verified : undefined,
  };
  const journeys = findJourneys(problem);

  const nameOf = (p: Place) =>
    p.kind === "stop"
      ? tt.stops[p.i].nom
      : p.kind === "station"
      ? stations[p.i].nom
      : null;
  const shapes = new Map<string, number>(); // tracé -> rang dans `TripAnswer.paths`
  const share = (path: { lat: number | string; lng: number | string }[]) => {
    const key = JSON.stringify(path.map(round));
    return shapes.get(key) ?? shapes.set(key, shapes.size).get(key)!;
  };
  const drawn = new Map<string, ReturnType<typeof street>>();
  const street = (mode: Mode, a: Spot, b: Spot) => {
    const r = s && a[mode] && b[mode] &&
      route(s, mode, a[mode], b[mode], OWN_MAX_M);
    const meters = r
      ? r.meters
      : DETOUR * haversineDistance(a.lat, a.lng, b.lat, b.lng);
    return {
      meters: Math.round(meters),
      path: share(r ? r.path : [a, b]),
      approx: !r,
    };
  };
  const draw = (mode: Mode, a: Spot, b: Spot) => {
    const key = [mode, a.lat, a.lng, b.lat, b.lng].join();
    return drawn.get(key) ?? drawn.set(key, street(mode, a, b)).get(key)!;
  };

  /** `unsure` : ce dont l'accès en fauteuil est inconnu, absent sans l'option. */
  const doubts = (known: Partial<Record<Unsure, boolean>>) => {
    const unsure = (Object.keys(known) as Unsure[]).filter((k) => !known[k]);
    return q.wheelchair && unsure.length ? { unsure } : {};
  };
  const legOf = (x: Timed, runs: Run[]): TripLeg => {
    const times = { start: iso(x.start), end: iso(x.end) };
    if (x.kind === "walk") {
      const [a, b] = [spotOf(x.from), spotOf(x.to)];
      return {
        kind: "walk",
        ...times,
        ...draw(onFoot, a, b),
        to: nameOf(x.to),
        ...doubts({ path: a.verified && b.verified }),
      };
    }
    if (x.kind === "own") {
      return { kind: "own", ...times, ...draw("bike", from, to), to: null };
    }
    if (x.kind === "bike") {
      const [a, b] = [stations[x.from], stations[x.to]];
      return {
        kind: "bike",
        ...times,
        ...draw("bike", a, b),
        from: { nom: a.nom, code: a.code, bikes: count(x.from, x.start) },
        to: { nom: b.nom, code: b.code, places: places(x.to, x.end) },
      };
    }
    const { run, i, j } = x;
    const served = run.stops.slice(i, j + 1).map((stop, k) => {
      const { nom, code, lat, lng } = tt.stops[stop];
      const t = k ? run.arr[i + k] : run.dep[i];
      return { nom, code, lat, lng, at: iso(t) };
    });
    const line = paths.get(run.trip.shape_id) ?? paths.get(run.trip.trace);
    const next = nextRun(runs, x);
    return {
      kind: "bus",
      ...times,
      ligne: run.trip.ligne,
      course: run.trip.course,
      pupitre: run.pupitre,
      run: { id: run.trip.id, midnight: run.midnight, on: i, off: j },
      stops: served,
      path: share(line ? cutPath(line, served) : served),
      margin: Math.round(x.margin / 1000),
      tight: x.tight,
      next: next &&
        {
          ligne: next.run.trip.ligne,
          course: next.run.trip.course,
          at: iso(next.at),
          ...(q.wheelchair && !next.run.trip.accessible && { unsure: true }),
        },
      ...doubts({
        bus: !!run.trip.accessible,
        on: !!tt.stops[run.stops[i]].accessible,
        off: !!tt.stops[run.stops[j]].accessible,
      }),
    };
  };
  const names = {
    stops: tt.stops.map((x) => x.nom),
    stations: stations.map((x) => x.code),
  };
  const tripOf = (j: Journey, runs: Run[]): Trip => ({
    id: idOf(j, names),
    key: keyOf(j, names),
    start: iso(j.start),
    end: iso(j.end),
    walk: Math.round(j.walk / 1000),
    bike: Math.round(j.bike / 1000),
    legs: j.steps.map((x) => legOf(x, runs)),
    disruptions: [],
  });
  // Le trajet d'un lien partagé, que la recherche ne retrouve pas toujours : commencé, fini, ou moins bon qu'un autre. Rien si
  // la clé en donne un autre (lien coupé, arrêts changés) : il passerait pour une proposition.
  const shared: Trip[] = [];
  if (q.keep) {
    const { id, key } = q.keep;
    const runs = runsIn(tripWindow(keyStart(key), false), true);
    const j = remake(key, { ...problem, runs }, names);
    if (j && idOf(j, names) === id) shared.push(tripOf(j, runs));
  }
  return {
    trips: [
      ...shared,
      ...journeys.map((j) => tripOf(j, runs))
        .filter((t) => t.id !== shared[0]?.id),
    ],
    paths: [...shapes.keys()].map((key) => JSON.parse(key)),
    timetable: serviceDays(tt, at).at(-1)!.services.size > 0,
  };
}

const jobs: Record<string, (...args: never[]) => unknown> = { prepare, trips };

// Une erreur est renvoyée à l'appelant au lieu de tuer le worker.
self.onmessage = async (
  { data: { id, kind, args } }: MessageEvent<
    { id: number; kind: string; args: never[] }
  >,
) => {
  try {
    self.postMessage({ id, result: await jobs[kind](...args) });
  } catch (e) {
    self.postMessage({ id, error: (e as Error).message });
  }
};
