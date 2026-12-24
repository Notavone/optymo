import type { Db } from "./db.ts";
import type { Coords } from "../shared/types.ts";

// Tracés affichés sur la carte : ceux d'Optymo suivent les bonnes rues mais tremblent de quelques mètres autour de l'axe.
// On les recale sur les rues d'OpenStreetMap. Affichage seulement : passages, prédictions et déviations gardent `path`.

const OVERPASS_URL = "https://overpass-api.de/api/interpreter";
// Territoire de Belfort et ses abords (sud, ouest, nord, est). Hors de cette zone, un tracé reste celui d'Optymo.
const ROADS_QUERY =
  `[out:json][timeout:120];way["highway"](47.40,6.70,47.83,7.15)["highway"!~"footway|path|cycleway|steps|track|bridleway|proposed|construction"];out geom qt;`;
// Le reste de la même zone, à pied ou à vélo : pour les itinéraires seulement (streets.ts), jamais pour les tracés des bus.
const PATHS_QUERY =
  `[out:json][timeout:120];way["highway"](47.40,6.70,47.83,7.15)["highway"~"^(footway|path|cycleway|steps|track|bridleway)$"];out geom qt;`;
const DAY_MS = 24 * 3600_000;
const ROADS_MAX_AGE_MS = 30 * DAY_MS;
const RETRY_MS = 23 * 3600_000; // un peu moins que la période de la tâche quotidienne, pour ne pas sauter un jour
const LINE_GONE_MS = 7 * DAY_MS;
const VERSION = 3; // à augmenter quand l'algorithme change : tous les tracés sont alors recalculés

const STEP_M = 20; // un point du tracé tous les 20 m
const CANDIDATE_M = 25; // rues envisagées autour de chaque point
const MAX_CANDIDATES = 24;
const OFFSET_SIGMA_M = 4; // écart habituel entre le tracé et l'axe de la rue
const DETOUR_M = 4; // tolérance entre distance par les rues et distance le long du tracé
// Rouler en sens interdit est possible mais coûte cher (par m) : il reste préférable de changer de chaussée sur un boulevard,
// mais un tracé d'Optymo à contresens d'une rue (couloir de bus absent d'OSM) la suit quand même.
const AGAINST_COST = 0.5;
const UTURN_COST = 10; // sans lui, le recalage ajoute de petits allers-retours aux carrefours larges
const MAX_DEVIATION_M = 25;
const MAX_LENGTH_CHANGE = 0.02;
const CHECK_STEP_M = 10;
const SIMPLIFY_M = 0.3; // moins d'un pixel au zoom maximal de la carte
const SPUR_M = 20;
const CELL_M = 100;

// Projection équirectangulaire à la latitude de Belfort, en mètres.
const KY = 6371e3 * Math.PI / 180;
const KX = KY * Math.cos(47.62 * Math.PI / 180);
export type P = [number, number];
export const toXY = (lat: number | string, lng: number | string): P => [
  Number(lng) * KX,
  Number(lat) * KY,
];
export const toLatLng = ([x, y]: P) => ({
  lat: Number((y / KY).toFixed(6)),
  lng: Number((x / KX).toFixed(6)),
});
export const gap = (a: P, b: P) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const length = (pts: P[]) =>
  pts.reduce((s, p, i) => i ? s + gap(pts[i - 1], p) : 0, 0);

export function project(p: P, a: P, b: P) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2
    ? Math.max(
      0,
      Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2),
    )
    : 0;
  const q: P = [a[0] + t * dx, a[1] + t * dy];
  return { t, q, d: gap(p, q) };
}

/** Retire les points à moins de `tolerance` m de la ligne sans eux (Douglas-Peucker) : OSM en a un à chaque passage piéton. */
function simplify(pts: P[], tolerance: number): P[] {
  let far = 0, max = tolerance;
  for (let i = 1; i < pts.length - 1; i++) {
    const { d } = project(pts[i], pts[0], pts.at(-1)!);
    if (d > max) [far, max] = [i, d];
  }
  if (!far) return pts.length > 2 ? [pts[0], pts.at(-1)!] : pts;
  return [
    ...simplify(pts.slice(0, far + 1), tolerance).slice(0, -1),
    ...simplify(pts.slice(far), tolerance),
  ];
}

/** Retire les allers-retours de moins de `max` m : au départ, au terminus ou à un carrefour large, ils ne font que déborder. */
const trimSpurs = (pts: P[], max: number) =>
  pts.filter((b, i) => {
    if (!i || i === pts.length - 1) return true;
    const a = pts[i - 1], c = pts[i + 1], ab = gap(a, b), bc = gap(b, c);
    const dot = (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]);
    return Math.min(ab, bc) > max || dot > -0.95 * ab * bc;
  });

/** Points tous les `step` m le long de `pts`, avec leur distance au départ ; le dernier point est toujours inclus. */
function sample(pts: P[], step: number) {
  const out: { p: P; along: number }[] = [];
  let done = 0, next = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], l = gap(a, b);
    for (; next < done + l; next += step) {
      const t = (next - done) / l;
      out.push({
        p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
        along: next,
      });
    }
    done += l;
  }
  out.push({ p: pts.at(-1)!, along: done });
  return out;
}

type Seg = { a: P; b: P };
/** Segments rangés par cases de 100 m. */
class Grid<T extends Seg> {
  #cells = new Map<string, T[]>();
  add(s: T) {
    const [x0, x1] = [s.a[0], s.b[0]].map((v) => Math.floor(v / CELL_M)).sort((
      a,
      b,
    ) => a - b);
    const [y0, y1] = [s.a[1], s.b[1]].map((v) => Math.floor(v / CELL_M)).sort((
      a,
      b,
    ) => a - b);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const k = `${x},${y}`, cell = this.#cells.get(k);
        if (cell) cell.push(s);
        else this.#cells.set(k, [s]);
      }
    }
  }
  /** Tous les segments à moins de 100 m de `p` (et d'autres un peu plus loin). */
  near(p: P) {
    const x = Math.floor(p[0] / CELL_M), y = Math.floor(p[1] / CELL_M);
    const out = new Set<T>();
    for (let i = x - 1; i <= x + 1; i++) {
      for (let j = y - 1; j <= y + 1; j++) {
        for (const s of this.#cells.get(`${i},${j}`) ?? []) out.add(s);
      }
    }
    return out;
  }
}

/** Plus grand écart des points de `from` à la ligne `to`, plafonné à 100 m. */
function maxDeviation(from: P[], to: P[]) {
  const grid = new Grid<Seg>();
  for (let i = 1; i < to.length; i++) grid.add({ a: to[i - 1], b: to[i] });
  let max = 0;
  for (const { p } of sample(from, CHECK_STEP_M)) {
    let d = CELL_M;
    for (const s of grid.near(p)) d = Math.min(d, project(p, s.a, s.b).d);
    max = Math.max(max, d);
  }
  return max;
}

/** Rue telle que renvoyée par Overpass (`out geom`). */
export type Way = {
  type?: string;
  nodes: number[];
  geometry: { lat: number; lon: number }[];
  tags: Record<string, string>;
};
type Edge = Seg & { from: number; to: number; l: number; against: number }; // against : 1 à contresens, 0 sinon
export type Roads = { out: Map<number, Edge[]>; grid: Grid<Edge> };

/** Sens de circulation d'un bus sur une rue : [dans l'ordre des nœuds, dans l'autre]. */
function directions(t: Record<string, string>) {
  if (
    t["oneway:bus"] === "no" || t["oneway:psv"] === "no" ||
    /opposite/.test(t.busway ?? "")
  ) return [true, true];
  if (t.oneway === "-1") return [false, true];
  const oneway = t.oneway === "yes" || t.highway === "motorway" ||
    t.junction === "roundabout" || t.junction === "circular";
  return [true, !oneway];
}

export function buildRoads(ways: Way[]): Roads {
  const roads: Roads = { out: new Map(), grid: new Grid() };
  const add = (from: number, to: number, a: P, b: P, allowed: boolean) => {
    const e = { from, to, a, b, l: gap(a, b), against: allowed ? 0 : 1 };
    const list = roads.out.get(from);
    if (list) list.push(e);
    else roads.out.set(from, [e]);
    roads.grid.add(e);
  };
  for (const { nodes, geometry, tags } of ways) {
    if (/^(bus_stop|platform)$/.test(tags.highway)) continue; // quais dessinés en contour, pas des rues
    const [forward, backward] = directions(tags);
    const pts = geometry.map((g) => toXY(g.lat, g.lon));
    for (let i = 1; i < nodes.length; i++) {
      add(nodes[i - 1], nodes[i], pts[i - 1], pts[i], forward);
      add(nodes[i], nodes[i - 1], pts[i], pts[i - 1], backward);
    }
  }
  return roads;
}

type Candidate = { e: Edge; at: number; q: P; d: number }; // at : distance (m) depuis le début du tronçon
type State = { c: Candidate; score: number; prev: State | null; via: P[] }; // via : carrefours franchis depuis prev

function candidates(roads: Roads, p: P) {
  const out: Candidate[] = [];
  for (const e of roads.grid.near(p)) {
    const { t, q, d } = project(p, e.a, e.b);
    if (d <= CANDIDATE_M) out.push({ e, at: t * e.l, q, d });
  }
  return out.sort((a, b) => a.d - b.d).slice(0, MAX_CANDIDATES);
}

type Reached = { d: number; extra: number; prev: number | null; p: P }; // extra : coût des contresens et demi-tours
/** Chemins les moins coûteux (Dijkstra) depuis un point d'un tronçon, jusqu'à `max` m : par nœud, longueur et nœud précédent. */
function reach(roads: Roads, from: Candidate, max: number) {
  const done = new Map<number, Reached>();
  const rest = from.e.l - from.at;
  const cost = (r: Reached) => r.d / DETOUR_M + r.extra;
  // shortcut: file triée à la main, elle ne dépasse pas quelques dizaines de nœuds.
  const queue: (Reached & { node: number })[] = [{
    d: rest,
    extra: rest * from.e.against * AGAINST_COST,
    node: from.e.to,
    prev: null,
    p: from.e.b,
  }];
  while (queue.length) {
    let k = 0;
    for (let i = 1; i < queue.length; i++) {
      if (cost(queue[i]) < cost(queue[k])) k = i;
    }
    const { node, ...r } = queue.splice(k, 1)[0];
    if (done.has(node) || r.d > max) continue;
    done.set(node, r);
    for (const e of roads.out.get(node) ?? []) {
      if (!done.has(e.to)) {
        queue.push({
          d: r.d + e.l,
          extra: r.extra + e.l * e.against * AGAINST_COST +
            (r.prev === null && e.to === from.e.from ? UTURN_COST : 0),
          node: e.to,
          prev: node,
          p: e.b,
        });
      }
    }
  }
  return done;
}

const offsetScore = (c: Candidate) => -(c.d ** 2) / (2 * OFFSET_SIGMA_M ** 2);

/** Meilleure façon d'arriver en `c`, `step` m plus loin que les états `states` ; null si aucune rue n'y mène. */
function advance(
  c: Candidate,
  states: { s: State; nodes: ReturnType<typeof reach> }[],
  step: number,
): State | null {
  type Move = { d: number; extra: number; via: () => P[] };
  let best: { s: State; score: number; via: () => P[] } | null = null;
  for (const { s, nodes } of states) {
    const { e, at, q } = s.c, against = c.e.against * AGAINST_COST;
    const moves: Move[] = [];
    if (e === c.e && c.at >= at - 3) { // même tronçon ; 3 m de recul tolérés
      const d = Math.max(0, c.at - at);
      moves.push({ d, extra: d * against, via: () => [] });
    }
    if (e.from === c.e.to && e.to === c.e.from) { // demi-tour sur place, sans aller au bout de la rue
      const d = Math.abs(c.at - (e.l - at));
      moves.push({ d, extra: UTURN_COST + d * against, via: () => [q, c.q] });
    }
    const start = nodes.get(c.e.from);
    if (start) {
      const via = () => {
        const out: P[] = [];
        for (let n: number | null = c.e.from; n !== null;) {
          const r: Reached = nodes.get(n)!;
          out.push(r.p);
          n = r.prev;
        }
        return out.reverse();
      };
      const extra = start.extra + c.at * against;
      moves.push({ d: start.d + c.at, extra, via });
    }
    for (const w of moves) {
      const score = s.score - Math.abs(w.d - step) / DETOUR_M - w.extra +
        offsetScore(c);
      if (!best || score > best.score) best = { s, score, via: w.via };
    }
  }
  return best && { c, score: best.score, prev: best.s, via: best.via() };
}

/**
 * Recale un tracé sur les rues : suite de tronçons la plus vraisemblable (Viterbi), proche du tracé, de même longueur et,
 * autant que possible, dans le sens de circulation. `error` si le résultat est douteux : la carte garde alors le tracé d'Optymo.
 */
export function matchPath(
  roads: Roads,
  path: Coords[],
): { path: { lat: number; lng: number }[] } | { error: string } {
  if (path.length < 2) return { error: "tracé vide" };
  const pts = path.map((c) => toXY(c.lat, c.lng));
  let states: State[] = [], last = 0;
  for (const { p, along } of sample(pts, STEP_M)) {
    const step = along - last;
    last = along;
    const from = states.map((s) => ({
      s,
      nodes: reach(roads, s.c, step * 4 + 60),
    }));
    states = candidates(roads, p).flatMap((c) =>
      along === 0
        ? [{ c, score: offsetScore(c), prev: null, via: [] }]
        : advance(c, from, step) ?? []
    );
    if (!states.length) {
      const { lat, lng } = toLatLng(p);
      return {
        error: `rupture près de ${lat.toFixed(5)}, ${lng.toFixed(5)}`,
      };
    }
  }
  const end = states.reduce((a, b) => b.score > a.score ? b : a);
  // Départ, carrefours et virages franchis, arrivée : les points recalés entre deux sont alignés, donc inutiles.
  const parts: P[][] = [[end.c.q]];
  for (let s: State | null = end; s; s = s.prev) {
    parts.push(s.prev ? s.via : [s.c.q]);
  }
  const out = trimSpurs(
    simplify(parts.reverse().flat(), SIMPLIFY_M),
    SPUR_M,
  );

  const change = length(out) / length(pts) - 1;
  if (out.length < 2 || Math.abs(change) > MAX_LENGTH_CHANGE) {
    return { error: `longueur changée de ${(change * 100).toFixed(1)} %` };
  }
  const dev = Math.max(maxDeviation(pts, out), maxDeviation(out, pts));
  if (dev > MAX_DEVIATION_M) return { error: `écart de ${Math.round(dev)} m` };
  return { path: out.map(toLatLng) };
}

/** Copie locale des rues. `lastTry` : dernier téléchargement tenté (ms). */
export type RoadStore = {
  modified: () => Promise<number | null>;
  read: () => Promise<string>;
  write: (text: string) => Promise<void>;
  lastTry: number;
};
export const onDisk = (file: string): RoadStore => ({
  modified: () => Deno.stat(file).then((s) => s.mtime!.getTime(), () => null),
  read: () => Deno.readTextFile(file),
  // Fichier provisoire puis renommage : un arrêt en pleine écriture ne laisse pas une copie tronquée.
  write: async (text) => {
    await Deno.writeTextFile(`${file}.tmp`, text);
    await Deno.rename(`${file}.tmp`, file);
  },
  lastTry: -Infinity,
});
export const roadsOnDisk = onDisk("data/osm-roads.json");
export const pathsOnDisk = onDisk("data/osm-paths.json");

export async function download(query: string) {
  const res = await fetch(OVERPASS_URL, {
    method: "POST",
    headers: { "User-Agent": "bus-map/1.0" },
    body: new URLSearchParams({ data: query }),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${OVERPASS_URL}`);
  return text;
}
export const downloadRoads = () => download(ROADS_QUERY);
export const downloadPaths = () => download(PATHS_QUERY);

/** Rues d'une réponse Overpass, qui signale un dépassement de délai par `remark`, avec un statut 200 et une liste tronquée. */
export function parseRoads(text: string): Way[] {
  const { elements, remark } = JSON.parse(text);
  if (remark) throw new Error(`Overpass : ${remark}`);
  if (!elements?.length) throw new Error("Overpass : réponse vide");
  return elements;
}

/**
 * Date (ms) de la copie des rues, renouvelée si elle a plus de 30 jours. En cas d'échec, l'ancienne reste et on ne
 * réessaie que le lendemain ; null s'il n'y en a encore aucune.
 */
export async function refreshRoads(
  store: RoadStore,
  download: () => Promise<string>,
  now: number,
) {
  const at = await store.modified();
  if (at !== null && now - at < ROADS_MAX_AGE_MS) return at;
  if (now - store.lastTry < RETRY_MS) return at;
  store.lastTry = now;
  try {
    const text = await download();
    parseRoads(text);
    await store.write(text);
    return await store.modified();
  } catch (e) {
    console.error("copie OSM :", (e as Error).message);
    return at;
  }
}

type LineRow = {
  shape_id: string;
  ligne: string;
  color: string;
  path: string;
  display_path: string | null;
  match_key: string | null;
  match_error: string | null;
  match_at: string | null;
};

/**
 * Tracés en service : ceux de la dernière réponse d'Optymo pour leur ligne (elle les date tous de la même heure), si elle
 * a moins de 7 jours. Les autres restent en base pour l'historique des passages.
 */
export const currentLines = (db: Db, now: number) =>
  db.prepare(`
    SELECT * FROM lines AS l
    WHERE updated_at = (SELECT MAX(updated_at) FROM lines WHERE ligne = l.ligne) AND updated_at > ?
    ORDER BY ligne, shape_id`)
    .all(new Date(now - LINE_GONE_MS).toISOString()) as LineRow[];

/**
 * Recale les tracés en service qui ne l'ont pas encore été avec cette copie des rues (`roadsAt`, ms). Un tracé modifié par
 * Optymo perd sa clé à l'enregistrement (`upsertLine`). Renvoie le nombre de tracés calculés.
 */
export async function matchLines(
  db: Db,
  roadsAt: number,
  readWays: () => Promise<Way[]>,
  now: number,
) {
  const key = `${VERSION}|${roadsAt}`;
  if (currentLines(db, now).every((l) => l.match_key === key)) return 0;
  const roads = buildRoads(await readWays());
  const todo = currentLines(db, now).filter((l) => l.match_key !== key);
  // `path = ?` : le tracé a pu changer pendant le calcul, le collecteur écrit depuis un autre thread.
  const save = db.prepare(
    "UPDATE lines SET display_path = ?, match_error = ?, match_key = ?, match_at = ? WHERE shape_id = ? AND path = ?",
  );
  for (const l of todo) {
    const r = matchPath(roads, JSON.parse(l.path));
    const ok = "path" in r;
    save.run(
      ok ? JSON.stringify(r.path) : null,
      ok ? null : r.error,
      key,
      new Date(now).toISOString(),
      l.shape_id,
      l.path,
    );
  }
  return todo.length;
}

/** Suivi du recalage (onglet Données). `pending` : pas encore calculés, affichés avec le tracé d'Optymo. */
export function matchStats(db: Db, now: number) {
  const lines = currentLines(db, now);
  return {
    total: lines.length,
    matched: lines.filter((l) => l.display_path).length,
    pending: lines.filter((l) => !l.match_key).length,
    at: lines.reduce<string | null>(
      (m, l) => l.match_at && (!m || l.match_at > m) ? l.match_at : m,
      null,
    ),
    fallbacks: lines.filter((l) => l.match_error).map((l) => ({
      shape_id: l.shape_id,
      ligne: l.ligne,
      reason: l.match_error!,
    })),
  };
}
