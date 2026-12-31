import { arrets } from "./arrets.ts";
import { type Db, transaction } from "./db.ts";
import {
  refreshCalendar,
  refreshTrafficInfos,
  refreshWeather,
} from "./external.ts";
import {
  haversineDistance,
  passesOnPath,
  projectOnPath,
} from "../shared/geoUtils.ts";
import {
  type BikeReading,
  fetchBikeStationHtml,
  fetchBuses,
  fetchGbfs,
  fetchLine,
  fetchPassagesHtml,
  getBikeStations,
  horodateToIso,
  iso,
  parseBikeStation,
  parsePassages,
} from "./optymo.ts";
import {
  type Coords,
  isSubStop,
  type OptymoItrObj,
  type Passage,
} from "../shared/types.ts";

const STOP_ON_SHAPE_M = 40; // un arrêt appartient au tracé s'il est à moins de 40 m
const BUS_ON_SHAPE_M = 50;
export const AT_START_M = 100; // un bus attend son départ jusqu'à 100 m après le premier arrêt
export const MAX_GAP_MS = 3 * 60_000; // au-delà, on n'interpole pas (PC éteint, trou de données)
const STOPS_ROUND_MS = 60_000; // 2,6 requêtes/s ; Optymo en a accepté 5/s pendant 15 s, sans ralentir (31/12/2026)
const POSITIONS_MS = 30_000;
const DAILY_MS = 24 * 3600_000;
const BIKES_ROUND_MS = 2 * 60_000;
const GBFS_STALE_MS = 5 * 60_000; // le flux des vélos est renouvelé chaque minute
const POSITION_AGE_MS = 30_000; // âge moyen d'une position à la collecte : ~15 s de retard du flux + une demi-période de collecte
const STILL_MS = 45_000; // plus d'une période de collecte : un bus arrêté à un feu ne compte pas comme en attente

/** stops : arrêts à moins de 40 m du tracé, triés par distance le long du tracé (m). ends : noms du premier et du dernier. */
export type Shape = {
  shape_id: string;
  ligne: string;
  path: Coords[];
  stops: { code: string; along: number }[];
  ends: [string, string];
  complete?: true; // suburbain : arrêts de l'horaire, tous connus
};
export type Sample = { lat: number; lng: number; t: number }; // t en ms epoch
type Seen = Sample & { fetched: number }; // collectée à `fetched` (ms epoch)

/**
 * Heure (ms) d'une position. Optymo renouvelle les positions toutes les 30 s mais tronque leur heure à la minute (`minute`) :
 * prise telle quelle, elle avait 0 à 60 s de retard. L'heure de collecte la situe à ~15 s près, sans sortir de sa minute.
 */
export const positionTime = (minute: number, fetched: number) =>
  Math.min(Math.max(fetched - POSITION_AGE_MS, minute), minute + 59_999);

/**
 * Même position que la précédente, revue dans la même minute ou trop tôt pour dire que le bus attend. Le délai se mesure
 * entre collectes (`fetched`) : ramenées dans leur minute, deux heures estimées à 30 s d'écart peuvent paraître à 50 s.
 */
export const isRepeat = (prev: Seen, cur: Seen) =>
  prev.lat === cur.lat && prev.lng === cur.lng &&
  (cur.fetched - prev.fetched < STILL_MS ||
    Math.floor(cur.t / 60_000) === Math.floor(prev.t / 60_000));

/** 1 si le tracé finit à la destination affichée `course`, -1 s'il en part (sens inverse), 0 si les noms ne le disent pas. */
function heading(shape: Shape, course: string) {
  const like = (n: string, c: string) =>
    c !== "" && n !== "" &&
    (n.toLowerCase().includes(c) || c.includes(n.toLowerCase()));
  const c = course.toLowerCase();
  // Suburbain ("Aéroparc/République") : départ et destination. Sert à préférer un tracé, pas à en écarter.
  const [a, b] = c.split("/");
  if (b !== undefined) {
    return shape.complete && like(shape.ends[0], a) && like(shape.ends[1], b)
      ? 1
      : 0;
  }
  const [from, to] = shape.ends.map((n) => like(n, c));
  return to ? 1 : from ? -1 : 0;
}

/**
 * Tracé sur lequel un bus a avancé de `prev` à `cur`. Plusieurs tracés d'une ligne partagent un tronc commun, où l'écart
 * au tracé ne les distingue pas : celui qui mène à la destination passe d'abord, puis le plus proche. Si le tracé
 * repasse par la même rue, le bon passage est celui où le bus avance d'autant que la distance parcourue.
 */
export function movingOn(
  shapes: Shape[],
  prev: Coords,
  cur: Coords,
  course: string,
) {
  let best:
    | { shape: Shape; a0: number; a1: number; off: number; to: number }
    | null = null;
  const moved = haversineDistance(prev.lat, prev.lng, cur.lat, cur.lng);
  for (const shape of shapes) {
    const to = heading(shape, course);
    if (to < 0) continue;
    const at = passesOnPath(shape.path, cur);
    const [p0, p1] = passesOnPath(shape.path, prev)
      .flatMap((a) => at.map((b) => [a, b]))
      .reduce((x, y) => gapTo(moved, y) < gapTo(moved, x) ? y : x);
    if (
      p0.offset > BUS_ON_SHAPE_M || p1.offset > BUS_ON_SHAPE_M ||
      p1.along <= p0.along
    ) continue;
    const off = p0.offset + p1.offset;
    if (!best || to > best.to || (to === best.to && off < best.off)) {
      best = { shape, a0: p0.along, a1: p1.along, off, to };
    }
  }
  return best;
}

type Pass = { along: number; offset: number };
const gapTo = (moved: number, [a, b]: Pass[]) =>
  Math.abs(b.along - a.along - moved);

/**
 * Distance (m) d'un bus le long de son tracé, null s'il en est à plus de 50 m. `after` : position de son dernier arrêt
 * desservi ; si le tracé repasse par la même rue, le bus est au premier passage qui suit.
 */
export function alongAfter(shape: Shape, p: Coords, after = 0) {
  const at = passesOnPath(shape.path, p).filter((x) =>
    x.offset <= BUS_ON_SHAPE_M
  );
  const next = at.find((x) => x.along >= after - BUS_ON_SHAPE_M) ?? at[0];
  return next ? next.along : null;
}

/** Tracé au départ duquel un bus attend : il mène à sa destination et commence là où est le bus. */
export function waitingAt(shapes: Shape[], p: Coords, course: string) {
  let best: { shape: Shape; along: number; off: number } | null = null;
  for (const shape of shapes) {
    if (!shape.stops.length || heading(shape, course) < 1) continue;
    const { along, offset } = projectOnPath(shape.path, p);
    if (offset > BUS_ON_SHAPE_M || along > shape.stops[0].along + AT_START_M) {
      continue;
    }
    if (!best || offset < best.off) best = { shape, along, off: offset };
  }
  return best;
}

/** Arrêts franchis entre deux positions successives d'un bus vers `course`, avec heure interpolée. */
export function detectArrivals(
  shapes: Shape[],
  prev: Sample,
  cur: Sample,
  course: string,
) {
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
      arrived_at: new Date(prev.t + ((s.along - a0) / (a1 - a0)) * dt)
        .toISOString(),
    }));
}

/** Tracé + arrêts qu'il dessert, dans l'ordre de passage : `served` (suburb.ts), sinon ceux d'Optymo à moins de 40 m. */
export function makeShape(
  shape_id: string,
  ligne: string,
  path: Coords[],
  stops: { code: string; nom: string; lat: number; lng: number }[],
  served?: Shape["stops"],
): Shape {
  if (served) {
    const nom = (code?: string) =>
      stops.find((s) => s.code === code)?.nom.replace(/ \([^()]*\)$/, "") ?? ""; // sans la commune
    return {
      shape_id,
      ligne,
      path,
      // shortcut: un arrêt desservi deux fois (lignes 9, 25 et 36) ne compte qu'au premier passage, le modèle suit les arrêts par
      // leur code ; à revoir si l'on veut prévoir le second.
      stops: served.filter((s, i) =>
        served.findIndex((x) => x.code === s.code) === i
      ),
      ends: [nom(served[0]?.code), nom(served.at(-1)?.code)],
      complete: true,
    };
  }
  const on = stops
    .filter((s) => !isSubStop(s.code))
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

/** Tracés connus en base (tous, ou `ids`), par shape_id, du plus ancien au dernier publié (`parseGtfs` en dépend). */
export function shapesFromDb(db: Db, ids?: string[]) {
  const stops = db.prepare("SELECT code, nom, lat, lng FROM stops").all() as {
    code: string;
    nom: string;
    lat: number;
    lng: number;
  }[];
  const rows = db.prepare(
    "SELECT shape_id, ligne, path, stops FROM lines ORDER BY updated_at, rowid",
  ).all() as {
    shape_id: string;
    ligne: string;
    path: string;
    stops: string | null;
  }[];
  return new Map(
    rows.filter((r) => !ids || ids.includes(r.shape_id)).map((
      r,
    ) => [
      r.shape_id,
      makeShape(
        r.shape_id,
        r.ligne,
        JSON.parse(r.path),
        stops,
        r.stops ? JSON.parse(r.stops) : undefined,
      ),
    ]),
  );
}

/** Enregistre un tracé d'Optymo. S'il a changé, son recalage sur les rues (roadMatch.ts) est à refaire. */
export const UPSERT_LINE = `
  INSERT INTO lines (shape_id, ligne, color, path, updated_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (shape_id) DO UPDATE SET
    display_path = CASE WHEN path = excluded.path THEN display_path END,
    match_key = CASE WHEN path = excluded.path THEN match_key END,
    match_error = CASE WHEN path = excluded.path THEN match_error END,
    match_at = CASE WHEN path = excluded.path THEN match_at END,
    stops = CASE WHEN path = excluded.path THEN stops END,
    ligne = excluded.ligne, color = excluded.color, path = excluded.path, updated_at = excluded.updated_at`;

/** Attente (ms) jusqu'aux prochaines 4 h à Paris, avant le premier bus. */
export function untilNight(t: number) {
  const now = Temporal.Instant.fromEpochMilliseconds(t).toZonedDateTimeISO(
    "Europe/Paris",
  );
  const today = now.withPlainTime("04:00").epochMilliseconds;
  return today > t
    ? today - t
    : now.add({ days: 1 }).withPlainTime("04:00").epochMilliseconds - t;
}

const stopCode = (src: string) => new URL(src).searchParams.get("ar")!;

const PASSAGES_DAYS = 90; // la table prend environ 1,2 M lignes par jour ; les modèles n'en relisent que 28 jours
/** Efface les vieilles annonces d'un arrêt. Arrêt par arrêt pour suivre l'index : un balayage de la table bloquerait l'API. */
export function prunePassages(db: Db, code: string, now: number) {
  db.prepare("DELETE FROM passages WHERE stop_code = ? AND fetched_at < ?")
    .run(code, new Date(now - PASSAGES_DAYS * 86_400_000).toISOString());
}

/** Lectures d'un flux de bus sans trou de plus de 3 min : depuis quand, et la dernière (ms). */
export type FeedReads = { since: number; last: number };

/**
 * Note une lecture de `count` bus. Un flux vide ne compte pas : en panne, Optymo répond `[]` ou `null` sans erreur (25 décembre
 * 2026, bus en circulation), et rien ne le distingue d'un réseau à l'arrêt.
 */
export function noteRead(r: FeedReads, count: number, now: number) {
  if (count === 0) return;
  if (now - r.last > MAX_GAP_MS) r.since = now;
  r.last = now;
}

/** `job` à raison d'une exécution à la fois par clé : une demande qui arrive pendant qu'elle tourne en reçoit le résultat. */
export function onePerKey<T>(job: (key: string) => Promise<T>) {
  const running = new Map<string, Promise<T>>();
  return (key: string) => {
    let p = running.get(key);
    if (!p) {
      p = job(key).finally(() => running.delete(key));
      running.set(key, p);
    }
    return p;
  };
}

/**
 * Enregistre un tour du flux des vélos, pour les stations déjà connues (`bike_stations`). Rend les fermetures et réouvertures,
 * notées en base, et `missing` : les stations absentes du flux, figées ou sans capacité connue, à lire sur leur page.
 */
export function recordBikes(db: Db, readings: BikeReading[], at: string) {
  const known = new Map(
    (db.prepare("SELECT code, nom, capacity FROM bike_stations").all() as {
      code: string;
      nom: string;
      capacity: number | null;
    }[]).map((s) => [s.code, s]),
  );
  const insert = db.prepare(
    "INSERT OR IGNORE INTO bike_status (station_code, fetched_at, updated_at, available, capacity) VALUES (?, ?, ?, ?, ?)",
  );
  const setCapacity = db.prepare(
    "UPDATE bike_stations SET capacity = ? WHERE code = ?",
  );
  const last = db.prepare(
    "SELECT installed, renting, returns FROM bike_station_changes WHERE station_code = ? ORDER BY rowid DESC LIMIT 1",
  );
  const change = db.prepare(
    "INSERT INTO bike_station_changes (station_code, at, installed, renting, returns) VALUES (?, ?, ?, ?, ?)",
  );
  const changes: string[] = [], missing = new Set(known.keys());
  transaction(db, () => {
    for (const r of readings) {
      const s = known.get(r.code);
      if (!s) continue;
      const now = [r.installed, r.renting, r.returning].map(Number);
      const was = last.get(r.code) as Record<string, number> | undefined;
      const before = was ? [was.installed, was.renting, was.returns] : [1, 1, 1];
      if (now.join() !== before.join()) {
        change.run(r.code, at, now[0], now[1], now[2]);
        changes.push(
          `${s.nom} : installée ${now[0]}, retrait ${now[1]}, retour ${now[2]}`,
        );
      }
      const capacity = r.capacity ?? s.capacity;
      if (
        capacity === null ||
        Date.parse(at) - Date.parse(r.updated_at) > GBFS_STALE_MS
      ) continue;
      missing.delete(r.code);
      insert.run(r.code, at, r.updated_at, r.available, capacity);
      if (capacity !== s.capacity) setCapacity.run(capacity, r.code);
    }
  });
  return { changes, missing: [...missing] };
}

const NO_SHAPE_MS = 3600_000;

/** `onLines` : appelé quand des tracés ont été relus chez Optymo ; `onPositions` : après chaque lecture des positions, même en échec. */
export function startCollector(
  db: Db,
  onLines: () => void = () => {},
  onPositions: () => void = () => {},
) {
  const shapesByLine = new Map<string, Shape[]>();
  const stops = arrets.map((a) => ({
    code: stopCode(a.src),
    nom: a.nom,
    lat: Number(a.lat),
    lng: Number(a.lng),
  }));
  const uniqueStops = [...new Map(stops.map((s) => [s.code, s])).values()];

  const upsertStop = db.prepare(
    "INSERT OR REPLACE INTO stops (code, nom, lat, lng) VALUES (?, ?, ?, ?)",
  );
  for (const s of uniqueStops) upsertStop.run(s.code, s.nom, s.lat, s.lng);

  const upsertLine = db.prepare(
    UPSERT_LINE,
  );
  const insertPos = db.prepare(
    `INSERT OR IGNORE INTO positions (pupitre, ligne, course, horodate, lat, lng, icone, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const prevPos = db.prepare(
    `SELECT ligne, course, horodate, fetched_at, lat, lng FROM positions
     WHERE pupitre = ? AND horodate < ? ORDER BY horodate DESC LIMIT 1`,
  );
  const insertArrival = db.prepare(
    `INSERT OR IGNORE INTO arrivals (pupitre, ligne, course, shape_id, stop_code, arrived_at) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertPassage = db.prepare(
    `INSERT INTO passages (fetched_at, stop_code, rank, ligne, destination, raw, eta_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  const loadShapes = (ligne: string, ids: string[]) =>
    shapesByLine.set(ligne, [...shapesFromDb(db, ids).values()]);
  /** À appeler quand les arrêts des tracés ont changé en base (suburb.ts). */
  const reloadShapes = () => {
    const all = shapesFromDb(db);
    for (const [ligne, list] of shapesByLine) {
      shapesByLine.set(ligne, list.map((s) => all.get(s.shape_id) ?? s));
    }
  };

  // Tracés déjà en base : disponibles même si Optymo ne répond pas au démarrage. Seulement la dernière publication de
  // chaque ligne : sous deux numéros, une même course compterait double (`detectDisruptions`).
  const stored = db.prepare(
    `SELECT shape_id, ligne FROM lines AS l
     WHERE updated_at = (SELECT MAX(updated_at) FROM lines WHERE ligne = l.ligne)`,
  )
    .all() as { shape_id: string; ligne: string }[];
  for (const ligne of new Set(stored.map((r) => r.ligne))) {
    loadShapes(
      ligne,
      stored.filter((r) => r.ligne === ligne).map((r) => r.shape_id),
    );
  }

  const noShape = new Map<string, number>(); // lignes sans tracé (84) et quand Optymo l'a dit : redemandées une heure après
  /** Vrai si la ligne a des tracés aujourd'hui, null si la lecture a échoué. */
  async function refreshLine(ligne: string) {
    try {
      const shapes = await fetchLine(ligne);
      if (!Array.isArray(shapes) || shapes.length === 0) {
        noShape.set(ligne, Date.now());
        return false;
      }
      const now = new Date().toISOString();
      for (const sh of shapes) {
        upsertLine.run(
          sh.shape_id,
          ligne,
          sh.color,
          JSON.stringify(sh.path),
          now,
        );
      }
      loadShapes(ligne, shapes.map((sh) => sh.shape_id));
      return true;
    } catch (e) {
      console.error(`ligne ${ligne}:`, (e as Error).message);
      return null;
    }
  }

  // Optymo ne publie que les tracés du jour : relus avant le premier bus, puis une heure plus tard si une ligne a échoué ou si
  // aucune n'a de tracé (une seule sans tracé est normale : elle ne roule pas ce jour-là).
  async function refreshLines() {
    const known = new Set(["1", "2", "3", "4", "5", ...shapesByLine.keys()]);
    const read: (boolean | null)[] = [];
    for (const l of known) read.push(await refreshLine(l));
    onLines();
    const again = read.includes(null) || !read.includes(true);
    setTimeout(refreshLines, again ? 3600_000 : untilNight(Date.now()));
  }

  const feedReads: Record<"urb" | "sub", FeedReads> = {
    urb: { since: 0, last: 0 },
    sub: { since: 0, last: 0 },
  };

  async function pollPositions() {
    try {
      const fetched = Date.now(), fetchedAt = new Date(fetched).toISOString();
      // Les deux réseaux indépendamment : une panne du flux suburbain ne bloque pas l'urbain.
      const buses: OptymoItrObj[] = [];
      for (const reseau of ["urb", "sub"] as const) {
        try {
          const list = Object.values(await fetchBuses(reseau) ?? {});
          buses.push(...list);
          noteRead(feedReads[reseau], list.length, fetched);
        } catch (e) {
          console.error(`positions ${reseau}:`, (e as Error).message);
        }
      }
      let added = 0, arrived = 0;
      const unknown = new Set<string>(); // lignes sans tracé
      for (const b of buses) {
        try {
          const cur = {
            lat: Number(b.lat),
            lng: Number(b.lng),
            t: positionTime(Date.parse(horodateToIso(b.horodate)), fetched),
            fetched,
          };
          const horodate = new Date(cur.t).toISOString();
          // Suburbain : `course` est un numéro, la destination lisible est dans `trajet`.
          const course = b.trajet ?? b.course;
          const row = prevPos.get(b.pupitre, horodate) as
            | {
              ligne: string;
              course: string;
              horodate: string;
              fetched_at: string;
              lat: number;
              lng: number;
            }
            | undefined;
          const prev = row?.ligne === b.ligne && row.course === course
            ? {
              lat: row.lat,
              lng: row.lng,
              t: Date.parse(row.horodate),
              fetched: Date.parse(row.fetched_at),
            }
            : null;
          if (prev && isRepeat(prev, cur)) continue;
          const res = insertPos.run(
            b.pupitre,
            b.ligne,
            course,
            horodate,
            cur.lat,
            cur.lng,
            b.icone ?? null,
            fetchedAt,
          );
          if (res.changes === 0) continue;
          added++;
          if (
            !shapesByLine.has(b.ligne) &&
            fetched - (noShape.get(b.ligne) ?? 0) > NO_SHAPE_MS
          ) unknown.add(b.ligne);
          if (!prev) continue;
          const found = detectArrivals(
            shapesByLine.get(b.ligne) ?? [],
            prev,
            cur,
            course ?? "",
          );
          for (const a of found) {
            arrived += Number(
              insertArrival.run(
                b.pupitre,
                b.ligne,
                course,
                a.shape_id,
                a.stop_code,
                a.arrived_at,
              ).changes,
            );
          }
        } catch (e) {
          console.error(`bus ${b.pupitre}:`, (e as Error).message);
        }
      }
      // Prises en compte au prochain tour. Un seul `onLines` pour toutes : il relit les horaires.
      Promise.all([...unknown].map(refreshLine))
        .then((ok) => ok.includes(true) && onLines());
      console.log(
        `${fetchedAt} positions: ${buses.length} bus, ${added} nouvelles, ${arrived} passages détectés`,
      );
    } catch (e) {
      console.error("positions:", (e as Error).message);
    }
    onPositions();
  }

  // Dernière page lue par arrêt, même vide : une page vide ne laisse aucune ligne en base.
  const lastPages = new Map<
    string,
    { fetched_at: string; passages: Passage[] }
  >();

  // Vingt visiteurs du même arrêt : une seule demande à Optymo, et la page enregistrée une fois.
  const recordStop = onePerKey(async (code: string) => {
    const now = Temporal.Instant.fromEpochMilliseconds(Date.now());
    const passages = parsePassages(await fetchPassagesHtml(code), now);
    const at = iso(now);
    for (const p of passages) {
      insertPassage.run(
        at,
        code,
        p.rank,
        p.ligne,
        p.destination,
        p.raw,
        p.eta_at,
      );
    }
    prunePassages(db, code, now.epochMilliseconds);
    const page = { fetched_at: at, passages };
    lastPages.set(code, page);
    return page;
  });

  // Un arrêt toutes les 60 s / N, temps de réponse compris, en boucle ; on ralentit après une erreur (429, réseau…).
  let i = 0;
  async function stopsTick() {
    const code = uniqueStops[i++ % uniqueStops.length].code;
    const start = performance.now();
    let delay: number;
    try {
      await recordStop(code);
      delay = Math.max(
        0,
        STOPS_ROUND_MS / uniqueStops.length - (performance.now() - start),
      );
    } catch (e) {
      console.error(`arrêt ${code}:`, (e as Error).message);
      delay = 60_000;
    }
    setTimeout(stopsTick, delay);
  }

  // Stations e-VLS : liste relue chaque jour, ou une heure après un échec ; état de toutes les stations toutes les 2 min.
  const upsertBikeStation = db.prepare(
    `INSERT INTO bike_stations (code, nom, lat, lng) VALUES (?, ?, ?, ?)
     ON CONFLICT (code) DO UPDATE SET nom = excluded.nom, lat = excluded.lat, lng = excluded.lng`,
  );
  const insertBikeStatus = db.prepare(
    `INSERT OR IGNORE INTO bike_status (station_code, fetched_at, updated_at, available, capacity) VALUES (?, ?, ?, ?, ?)`,
  );
  const setBikeCapacity = db.prepare(
    "UPDATE bike_stations SET capacity = ? WHERE code = ?",
  );
  let bikeCodes =
    (db.prepare("SELECT code FROM bike_stations").all() as { code: string }[])
      .map((r) => r.code);

  async function refreshBikeStations() {
    let delay = DAILY_MS;
    try {
      const stations = await getBikeStations();
      if (!stations.length) throw new Error("liste vide");
      for (const s of stations) {
        upsertBikeStation.run(s.code, s.nom, s.lat, s.lng);
      }
      bikeCodes = stations.map((s) => s.code);
      // Stations disparues de la liste ; leurs relevés (bike_status) restent.
      db.prepare(
        "DELETE FROM bike_stations WHERE code NOT IN (SELECT value FROM json_each(?))",
      ).run(JSON.stringify(bikeCodes));
    } catch (e) {
      console.error("stations vélos:", (e as Error).message);
      delay = 3600_000;
    }
    setTimeout(refreshBikeStations, delay);
  }

  /** Secours : la page de chaque station que le flux n'a pas donnée, réparties sur le tour. */
  async function readBikePages(codes: string[]) {
    let failed = 0;
    for (const code of codes) {
      const now = Temporal.Instant.fromEpochMilliseconds(Date.now());
      try {
        const s = parseBikeStation(await fetchBikeStationHtml(code), now);
        failed = 0; // le site répond
        if (!s) throw new Error("réponse illisible"); // passagère : « Station inconnue »
        insertBikeStatus.run(
          code,
          iso(now),
          s.updated_at,
          s.available,
          s.capacity,
        );
        setBikeCapacity.run(s.capacity, code);
      } catch (e) {
        console.error(`station vélos ${code}:`, (e as Error).message);
        if (++failed === 3) return; // site en panne : inutile d'insister avant le tour suivant
      }
      await new Promise((ok) =>
        setTimeout(ok, BIKES_ROUND_MS / bikeCodes.length)
      );
    }
  }

  // Un tour toutes les 2 min, pas plus : les médianes des modèles comptent les relevés.
  async function bikesTick() {
    const start = performance.now();
    let missing = bikeCodes;
    try {
      const readings = await fetchGbfs();
      const round = recordBikes(db, readings, new Date().toISOString());
      missing = round.missing;
      for (const c of round.changes) console.warn(`station vélos ${c}`);
      if (missing.length) {
        console.error(`flux vélos: ${missing.length} stations sans relevé`);
      }
    } catch (e) {
      console.error("flux vélos:", (e as Error).message);
    }
    await readBikePages(missing);
    setTimeout(
      bikesTick,
      Math.max(0, BIKES_ROUND_MS - (performance.now() - start)),
    );
  }

  // Données externes du modèle ML : météo chaque heure, infos trafic toutes les 10 min, calendrier chaque jour.
  const every = (name: string, f: (db: Db) => Promise<void>, ms: number) => {
    const run = () =>
      f(db).catch((e) => console.error(`${name}:`, (e as Error).message));
    run();
    setInterval(run, ms);
  };
  every("météo", refreshWeather, 3600_000);
  every("infos trafic", refreshTrafficInfos, 10 * 60_000);
  every("calendrier", refreshCalendar, DAILY_MS);

  refreshBikeStations().then(bikesTick);

  (async () => {
    await refreshLines();
    await pollPositions();
    setInterval(pollPositions, POSITIONS_MS);
    stopsTick();
  })();

  return { recordStop, lastPages, feedReads, shapesByLine, reloadShapes };
}
