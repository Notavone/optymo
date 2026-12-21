import { arrets } from "./arrets.ts";
import type { Db } from "./db.ts";
import { refreshCalendar, refreshTrafficInfos, refreshWeather } from "./external.ts";
import { projectOnPath } from "./geoUtils.ts";
import {
  fetchBikeStationHtml,
  fetchBuses,
  fetchLine,
  fetchPassagesHtml,
  getBikeStations,
  horodateToIso,
  iso,
  parseBikeStation,
  parsePassages,
} from "./optymo.ts";
import type { Coords, OptymoItrObj } from "./types.ts";

const STOP_ON_SHAPE_M = 40; // un arrêt appartient au tracé s'il est à moins de 40 m
const BUS_ON_SHAPE_M = 50;
const AT_START_M = 100; // un bus attend son départ jusqu'à 100 m après le premier arrêt
const MAX_GAP_MS = 3 * 60_000; // au-delà, on n'interpole pas (PC éteint, trou de données)
const STOPS_ROUND_MS = 2 * 60_000;
const POSITIONS_MS = 30_000;
const LINES_REFRESH_MS = 24 * 3600_000;
const BIKES_ROUND_MS = 2 * 60_000;

/** stops : arrêts à moins de 40 m du tracé, triés par distance le long du tracé (m). ends : noms du premier et du dernier. */
export type Shape = { shape_id: string; ligne: string; path: Coords[]; stops: { code: string; along: number }[]; ends: [string, string] };
export type Sample = { lat: number; lng: number; t: number }; // t en ms epoch

/** 1 si le tracé finit à la destination affichée `course`, -1 s'il en part (sens inverse), 0 si les noms ne le disent pas. */
function heading(shape: Shape, course: string) {
  if (course.includes("/")) return 0; // suburbain ("Aéroparc/République") : nos tracés n'en connaissent que les arrêts urbains
  const c = course.toLowerCase();
  const [from, to] = shape.ends.map((n) => c !== "" && n !== "" && (n.toLowerCase().includes(c) || c.includes(n.toLowerCase())));
  return to ? 1 : from ? -1 : 0;
}

/**
 * Tracé sur lequel un bus a avancé de `prev` à `cur`. Plusieurs tracés d'une ligne partagent un tronc commun, où l'écart
 * au tracé ne les distingue pas : celui qui mène à la destination passe d'abord, puis le plus proche.
 */
export function movingOn(shapes: Shape[], prev: Coords, cur: Coords, course: string) {
  let best: { shape: Shape; a0: number; a1: number; off: number; to: number } | null = null;
  for (const shape of shapes) {
    const to = heading(shape, course);
    if (to < 0) continue;
    const p0 = projectOnPath(shape.path, prev);
    const p1 = projectOnPath(shape.path, cur);
    if (p0.offset > BUS_ON_SHAPE_M || p1.offset > BUS_ON_SHAPE_M || p1.along <= p0.along) continue;
    const off = p0.offset + p1.offset;
    if (!best || to > best.to || (to === best.to && off < best.off)) best = { shape, a0: p0.along, a1: p1.along, off, to };
  }
  return best;
}

/** Tracé au départ duquel un bus attend : il mène à sa destination et commence là où est le bus. */
export function waitingAt(shapes: Shape[], p: Coords, course: string) {
  let best: { shape: Shape; along: number; off: number } | null = null;
  for (const shape of shapes) {
    if (!shape.stops.length || heading(shape, course) < 1) continue;
    const { along, offset } = projectOnPath(shape.path, p);
    if (offset > BUS_ON_SHAPE_M || along > shape.stops[0].along + AT_START_M) continue;
    if (!best || offset < best.off) best = { shape, along, off: offset };
  }
  return best;
}

/** Arrêts franchis entre deux positions successives d'un bus vers `course`, avec heure interpolée. */
export function detectArrivals(shapes: Shape[], prev: Sample, cur: Sample, course: string) {
  const dt = cur.t - prev.t;
  if (dt <= 0 || dt > MAX_GAP_MS) return [];
  const best = movingOn(shapes, prev, cur, course);
  if (!best) return [];
  const { shape, a0, a1 } = best;
  return shape.stops
    .filter((s) => s.along > a0 && s.along <= a1)
    .map((s) => ({
      shape_id: shape.shape_id,
      stop_code: s.code,
      arrived_at: new Date(prev.t + ((s.along - a0) / (a1 - a0)) * dt).toISOString(),
    }));
}

/** Tracé + arrêts qu'il dessert (à moins de 40 m), triés dans l'ordre de passage. */
export function makeShape(shape_id: string, ligne: string, path: Coords[], stops: { code: string; nom: string; lat: number; lng: number }[]): Shape {
  const on = stops
    .map((s) => ({ code: s.code, nom: s.nom, ...projectOnPath(path, s) }))
    .filter((s) => s.offset <= STOP_ON_SHAPE_M)
    .sort((a, b) => a.along - b.along);
  return {
    shape_id,
    ligne,
    path,
    stops: on.map(({ code, along }) => ({ code, along })),
    ends: [on[0]?.nom ?? "", on.at(-1)?.nom ?? ""],
  };
}

/** Tous les tracés connus en base, par shape_id. */
export function shapesFromDb(db: Db) {
  const stops = db.prepare("SELECT code, nom, lat, lng FROM stops").all() as { code: string; nom: string; lat: number; lng: number }[];
  const rows = db.prepare("SELECT shape_id, ligne, path FROM lines").all() as { shape_id: string; ligne: string; path: string }[];
  return new Map(rows.map((r) => [r.shape_id, makeShape(r.shape_id, r.ligne, JSON.parse(r.path), stops)]));
}

const stopCode = (src: string) => new URL(src).searchParams.get("ar")!;

export function startCollector(db: Db) {
  const shapesByLine = new Map<string, Shape[]>();
  const stops = arrets.map((a) => ({ code: stopCode(a.src), nom: a.nom, lat: Number(a.lat), lng: Number(a.lng) }));
  const uniqueStops = [...new Map(stops.map((s) => [s.code, s])).values()];

  const upsertStop = db.prepare("INSERT OR REPLACE INTO stops (code, nom, lat, lng) VALUES (?, ?, ?, ?)");
  for (const s of uniqueStops) upsertStop.run(s.code, s.nom, s.lat, s.lng);

  const upsertLine = db.prepare(
    "INSERT OR REPLACE INTO lines (shape_id, ligne, color, path, updated_at) VALUES (?, ?, ?, ?, ?)",
  );
  const insertPos = db.prepare(
    `INSERT OR IGNORE INTO positions (pupitre, ligne, course, horodate, lat, lng, icone, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const prevPos = db.prepare(
    `SELECT ligne, course, horodate, lat, lng FROM positions
     WHERE pupitre = ? AND horodate < ? ORDER BY horodate DESC LIMIT 1`,
  );
  const insertArrival = db.prepare(
    `INSERT OR IGNORE INTO arrivals (pupitre, ligne, course, shape_id, stop_code, arrived_at) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertPassage = db.prepare(
    `INSERT INTO passages (fetched_at, stop_code, rank, ligne, destination, raw, eta_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  function loadShapes(ligne: string, shapes: { shape_id: string; path: Coords[] }[]) {
    shapesByLine.set(ligne, shapes.map((sh) => makeShape(sh.shape_id, ligne, sh.path, uniqueStops)));
  }

  // Tracés déjà en base : disponibles même si Optymo ne répond pas au démarrage.
  const stored = db.prepare("SELECT shape_id, ligne, path FROM lines").all() as { shape_id: string; ligne: string; path: string }[];
  for (const ligne of new Set(stored.map((r) => r.ligne))) {
    loadShapes(ligne, stored.filter((r) => r.ligne === ligne).map((r) => ({ shape_id: r.shape_id, path: JSON.parse(r.path) })));
  }

  async function refreshLine(ligne: string) {
    try {
      const shapes = await fetchLine(ligne);
      if (!Array.isArray(shapes) || shapes.length === 0) return;
      const now = new Date().toISOString();
      for (const sh of shapes) upsertLine.run(sh.shape_id, ligne, sh.color, JSON.stringify(sh.path), now);
      loadShapes(ligne, shapes);
    } catch (e) {
      console.error(`ligne ${ligne}:`, (e as Error).message);
    }
  }

  async function refreshLines() {
    const known = new Set(["1", "2", "3", "4", "5", ...shapesByLine.keys()]);
    for (const l of known) await refreshLine(l);
  }

  async function pollPositions() {
    try {
      const fetchedAt = new Date().toISOString();
      // Les deux réseaux indépendamment : une panne du flux suburbain ne bloque pas l'urbain.
      const buses: OptymoItrObj[] = [];
      for (const reseau of ["urb", "sub"] as const) {
        try {
          buses.push(...Object.values(await fetchBuses(reseau)));
        } catch (e) {
          console.error(`positions ${reseau}:`, (e as Error).message);
        }
      }
      let added = 0, arrived = 0;
      for (const b of buses) {
        const horodate = horodateToIso(b.horodate);
        // Suburbain : `course` est un numéro, la destination lisible est dans `trajet`.
        const course = b.trajet ?? b.course;
        const res = insertPos.run(b.pupitre, b.ligne, course, horodate, Number(b.lat), Number(b.lng), b.icone ?? null, fetchedAt);
        if (res.changes === 0) continue;
        added++;
        if (!shapesByLine.has(b.ligne)) refreshLine(b.ligne); // nouvelle ligne : prise en compte au prochain tour
        const prev = prevPos.get(b.pupitre, horodate) as
          | { ligne: string; course: string; horodate: string; lat: number; lng: number }
          | undefined;
        if (!prev || prev.ligne !== b.ligne || prev.course !== course) continue;
        const found = detectArrivals(
          shapesByLine.get(b.ligne) ?? [],
          { lat: prev.lat, lng: prev.lng, t: Date.parse(prev.horodate) },
          { lat: Number(b.lat), lng: Number(b.lng), t: Date.parse(horodate) },
          course ?? "",
        );
        for (const a of found) {
          arrived += Number(insertArrival.run(b.pupitre, b.ligne, course, a.shape_id, a.stop_code, a.arrived_at).changes);
        }
      }
      console.log(`${fetchedAt} positions: ${buses.length} bus, ${added} nouvelles, ${arrived} passages détectés`);
    } catch (e) {
      console.error("positions:", (e as Error).message);
    }
  }

  async function recordStop(code: string) {
    const now = Temporal.Instant.fromEpochMilliseconds(Date.now());
    const passages = parsePassages(await fetchPassagesHtml(code), now);
    const at = iso(now);
    for (const p of passages) insertPassage.run(at, code, p.rank, p.ligne, p.destination, p.raw, p.eta_at);
    return passages;
  }

  // Un arrêt toutes les 2 min / N, en boucle ; on ralentit après une erreur (429, réseau…).
  let i = 0;
  async function stopsTick() {
    const code = uniqueStops[i++ % uniqueStops.length].code;
    let delay = STOPS_ROUND_MS / uniqueStops.length;
    try {
      await recordStop(code);
    } catch (e) {
      console.error(`arrêt ${code}:`, (e as Error).message);
      delay = 60_000;
    }
    setTimeout(stopsTick, delay);
  }

  // Stations e-VLS : liste rafraîchie chaque jour, état d'une station toutes les 2 min / N.
  const upsertBikeStation = db.prepare(
    `INSERT INTO bike_stations (code, nom, lat, lng) VALUES (?, ?, ?, ?)
     ON CONFLICT (code) DO UPDATE SET nom = excluded.nom, lat = excluded.lat, lng = excluded.lng`,
  );
  const insertBikeStatus = db.prepare(
    `INSERT OR IGNORE INTO bike_status (station_code, fetched_at, updated_at, available, capacity) VALUES (?, ?, ?, ?, ?)`,
  );
  const setBikeCapacity = db.prepare("UPDATE bike_stations SET capacity = ? WHERE code = ?");
  let bikeCodes = (db.prepare("SELECT code FROM bike_stations").all() as { code: string }[]).map((r) => r.code);

  async function refreshBikeStations() {
    try {
      const stations = await getBikeStations();
      for (const s of stations) upsertBikeStation.run(s.code, s.nom, s.lat, s.lng);
      if (stations.length) bikeCodes = stations.map((s) => s.code);
    } catch (e) {
      console.error("stations vélos:", (e as Error).message);
    }
  }

  let j = 0;
  async function bikesTick() {
    let delay = bikeCodes.length ? BIKES_ROUND_MS / bikeCodes.length : 60_000;
    const code = bikeCodes[j++ % bikeCodes.length];
    try {
      if (code) {
        const now = Temporal.Instant.fromEpochMilliseconds(Date.now());
        const s = parseBikeStation(await fetchBikeStationHtml(code), now);
        if (!s) throw new Error("réponse illisible");
        insertBikeStatus.run(code, iso(now), s.updated_at, s.available, s.capacity);
        setBikeCapacity.run(s.capacity, code);
      }
    } catch (e) {
      console.error(`station vélos ${code}:`, (e as Error).message);
      delay = 60_000;
    }
    setTimeout(bikesTick, delay);
  }

  // Données externes du modèle ML : météo chaque heure, infos trafic toutes les 10 min, calendrier chaque jour.
  const every = (name: string, f: (db: Db) => Promise<void>, ms: number) => {
    const run = () => f(db).catch((e) => console.error(`${name}:`, (e as Error).message));
    run();
    setInterval(run, ms);
  };
  every("météo", refreshWeather, 3600_000);
  every("infos trafic", refreshTrafficInfos, 10 * 60_000);
  every("calendrier", refreshCalendar, LINES_REFRESH_MS);

  refreshBikeStations().then(bikesTick);
  setInterval(refreshBikeStations, LINES_REFRESH_MS);

  (async () => {
    await refreshLines();
    setInterval(refreshLines, LINES_REFRESH_MS);
    await pollPositions();
    setInterval(pollPositions, POSITIONS_MS);
    stopsTick();
  })();

  return { recordStop, shapesByLine };
}
