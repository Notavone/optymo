import type { Relief } from "./relief.ts";
import { gap, type P, project, toLatLng, toXY, type Way } from "./roadMatch.ts";

// Distances et trajets par les rues d'OpenStreetMap, à pied, en fauteuil et à vélo, pour les itinéraires. Une montée compte comme
// des mètres de plus : les distances cherchées sont des mètres « équivalents à plat », différents dans les deux sens.

export type Mode = "foot" | "wheel" | "bike";
export type Point = { lat: number; lng: number };
/** Place d'un point sur une rue : tronçon, distance (m) depuis son nœud a, point de la rue et écart (m) à celle-ci. */
export type Anchor = { p: Point; seg: number; at: number; q: P; d: number };

/** Listes rangées par clé, bout à bout : celle de la clé k va de start[k] à start[k + 1]. */
type Lists = { start: Uint32Array; items: Uint32Array };
/** Réseau en tableaux typés : un objet par tronçon pèserait plusieurs centaines de Mo. */
export type Streets = {
  x: Float64Array; // nœuds, en mètres
  y: Float64Array;
  a: Uint32Array; // tronçons : nœuds des deux bouts, longueur (m), droits de passage
  b: Uint32Array;
  len: Float64Array;
  access: Uint8Array;
  slope: Float32Array; // pente de a vers b, 0 si elle est inconnue
  climb: Record<Mode, number>; // mètres à plat que vaut un mètre de montée
  around: Lists; // tronçons par nœud
  grid: Lists & { x0: number; y0: number; cols: number; rows: number }; // tronçons par case de 100 m
  // Brouillon des recherches : une valeur ne compte que si seen = gen, ce qui évite de tout effacer à chaque appel.
  dist: Float64Array;
  prev: Int32Array;
  seen: Uint32Array;
  gen: number;
};

const FOOT = 1, BIKE_AB = 2, BIKE_BA = 4, WHEEL = 8; // à vélo : de a vers b, de b vers a
// Voies ouvertes à pied avant `dropIslands` : toutes, et celles qu'un fauteuil ne peut pas prendre.
const WAY = 16, BARRED = 32;
const ALLEY = 64; // allée de parking ou d'accès à un bâtiment
const MASK = {
  foot: FOOT,
  wheel: WHEEL,
  bike: BIKE_AB | BIKE_BA,
  way: WAY,
  barred: BARRED,
};
const CELL_M = 100;
const MAX_ANCHOR_M = 300;
/** Jusqu'où préférer une vraie rue à une allée située à `d` m : l'allée mène souvent à l'arrière du lieu, par un long détour. */
const pastAlley = (d: number) => Math.min(2 * d, d + 30, MAX_ANCHOR_M);

const NOT_STREET =
  /^(bus_stop|platform|proposed|construction|elevator|raceway|rest_area|services)$/;
const FAST = /^(motorway|trunk)(_link)?$/;
const GRANTED = /^(yes|designated|permissive)$/;
const CLOSED = /^(no|private)$/;
const CYCLEWAYS = [
  "cycleway",
  "cycleway:left",
  "cycleway:right",
  "cycleway:both",
];

/** Interdite aux voitures seulement : une voie de bus, ou une rue privée qui a un nom (zones d'activité). */
const walkedAnyway = (t: Record<string, string>) =>
  t.access === "no"
    ? GRANTED.test(t.bus) || GRANTED.test(t.psv)
    : !!t.name && /^(residential|service|unclassified)$/.test(t.highway);

function onFoot(t: Record<string, string>) {
  if (GRANTED.test(t.foot)) return true;
  if (CLOSED.test(t.foot)) return false;
  if (CLOSED.test(t.access) && !walkedAnyway(t)) return false;
  return !FAST.test(t.highway) || /^(yes|both|left|right)$/.test(t.sidewalk);
}

/** Voie piétonne permise en fauteuil : ni un escalier, ni dite non accessible. Pente, trottoirs et revêtement sont ignorés. */
const byWheel = (t: Record<string, string>) =>
  t.highway !== "steps" && t.wheelchair !== "no";

/** Sens permis à vélo sur une rue : [dans l'ordre des nœuds, dans l'autre]. */
function byBike(t: Record<string, string>) {
  if (FAST.test(t.highway) || t.highway === "steps") return [false, false];
  if (!GRANTED.test(t.bicycle)) {
    // Rues piétonnes (highway=pedestrian) permises : au centre de Belfort, on y roule au pas.
    const closed = /^(footway|bridleway|corridor)$/.test(t.highway) ||
      /^(no|private|use_sidepath)$/.test(t.bicycle) || CLOSED.test(t.access);
    if (closed) return [false, false];
  }
  const own = t["oneway:bicycle"];
  const contraflow = CYCLEWAYS.some((k) =>
    t[k]?.startsWith("opposite") || (!own && t[`${k}:oneway`] === "no")
  );
  if (contraflow) return [true, true];
  const roundabout = /^(roundabout|circular)$/.test(t.junction);
  const oneway = own ?? t.oneway ?? (roundabout ? "yes" : "no");
  return [oneway !== "-1", oneway !== "yes"];
}

/** `each` donne tous les couples (clé, élément), deux fois de suite : pour compter, puis pour ranger. */
function group(
  keys: number,
  each: (add: (key: number, item: number) => void) => void,
): Lists {
  const start = new Uint32Array(keys + 1);
  each((k) => start[k + 1]++);
  for (let k = 0; k < keys; k++) start[k + 1] += start[k];
  const items = new Uint32Array(start[keys]), next = start.slice();
  each((k, item) => items[next[k]++] = item);
  return { start, items };
}

/**
 * Retire un mode des tronçons hors du plus grand réseau où l'on va de partout à partout (composantes fortement connexes, par
 * Kosaraju) : un point n'est jamais placé sur un îlot, ni au bout d'une impasse à sens unique. `ab`, `ba` : droits du mode.
 */
function dropIslands(s: Streets, ab: number, ba: number) {
  const n = s.x.length, { start, items } = s.around;
  const mark = new Int32Array(n), at = new Uint32Array(n);
  /** Parcours en profondeur depuis chaque nœud de `roots` ; rend les nœuds dans l'ordre où l'on en sort. */
  const pass = (roots: Uint32Array, out: number, back: number) => {
    const order = new Uint32Array(n);
    let k = 0, main = -1, best = 0;
    mark.fill(-1);
    at.set(start.subarray(0, n));
    for (const root of roots) {
      if (mark[root] >= 0) continue;
      const first = k, stack = [root];
      mark[root] = root;
      while (stack.length) {
        const u = stack[stack.length - 1];
        if (at[u] === start[u + 1]) {
          order[k++] = stack.pop()!;
          continue;
        }
        const e = items[at[u]++], ahead = s.a[e] === u;
        const v = ahead ? s.b[e] : s.a[e];
        if (mark[v] >= 0 || !(s.access[e] & (ahead ? out : back))) continue;
        mark[v] = root;
        stack.push(v);
      }
      if (k - first > best) [main, best] = [root, k - first];
    }
    return { order, main };
  };
  const { order } = pass(Uint32Array.from(s.x, (_, i) => i), ab, ba);
  const { main } = pass(order.reverse(), ba, ab);
  s.access.forEach((v, e) => {
    if (mark[s.a[e]] !== main || mark[s.b[e]] !== main) {
      s.access[e] = v & ~(ab | ba);
    }
  });
}

/** Pont ou tunnel : les altitudes sont celles du sol, au-dessous ou au-dessus. */
const offGround = (t: Record<string, string>) =>
  [t.bridge, t.tunnel].some((v) => v && v !== "no");

/**
 * Réseau des rues et chemins : les réponses d'Overpass mises bout à bout, elles partagent les mêmes nœuds. Sans `relief`, tout
 * est plat.
 */
export function buildStreets(
  ways: Way[],
  relief: Relief | null = null,
  climb: Record<Mode, number> = { foot: 0, wheel: 0, bike: 0 },
): Streets {
  const rank = new Map<number, number>(); // nœud OSM → rang
  const xs: number[] = [], ys: number[] = [], zs: number[] = [];
  const as: number[] = [], bs: number[] = [];
  const lens: number[] = [], rights: number[] = [], slopes: number[] = [];
  for (const { nodes, geometry, tags } of ways) {
    if (NOT_STREET.test(tags.highway)) continue;
    const [ab, ba] = byBike(tags);
    const walk = !onFoot(tags)
      ? 0
      : FOOT | WAY | (byWheel(tags) ? WHEEL : BARRED);
    let right = walk | (ab ? BIKE_AB : 0) | (ba ? BIKE_BA : 0);
    if (!right) continue;
    if (/^(driveway|parking_aisle)$/.test(tags.service)) right |= ALLEY;
    const flat = offGround(tags);
    let last = -1;
    nodes.forEach((id, i) => {
      let n = rank.get(id);
      if (n === undefined) {
        rank.set(id, n = xs.length);
        const { lat, lon } = geometry[i], [x, y] = toXY(lat, lon);
        xs.push(x);
        ys.push(y);
        zs.push(relief?.(lat, lon) ?? 0);
      }
      if (i) {
        as.push(last);
        bs.push(n);
        const len = gap([xs[last], ys[last]], [xs[n], ys[n]]);
        lens.push(len);
        rights.push(right);
        slopes.push(flat ? 0 : (zs[n] - zs[last]) / len || 0); // NaN : altitude inconnue, ou longueur nulle
      }
      last = n;
    });
  }
  const x = Float64Array.from(xs), y = Float64Array.from(ys);
  const a = Uint32Array.from(as), b = Uint32Array.from(bs);
  const access = Uint8Array.from(rights);

  const cell = (v: number) => Math.floor(v / CELL_M);
  const span = (v: Float64Array) => {
    const from = cell(v.reduce((m, n) => Math.min(m, n), Infinity));
    const to = cell(v.reduce((m, n) => Math.max(m, n), -Infinity));
    return [from, Math.max(0, to - from + 1)];
  };
  const [x0, cols] = span(x), [y0, rows] = span(y);
  const inCells = group(cols * rows, (add) =>
    a.forEach((n, e) => {
      const m = b[e];
      const right = cell(Math.max(x[n], x[m])) - x0;
      const top = cell(Math.max(y[n], y[m])) - y0;
      for (let i = cell(Math.min(x[n], x[m])) - x0; i <= right; i++) {
        for (let j = cell(Math.min(y[n], y[m])) - y0; j <= top; j++) {
          add(i * rows + j, e);
        }
      }
    }));
  const streets: Streets = {
    x,
    y,
    a,
    b,
    len: Float64Array.from(lens),
    access,
    slope: Float32Array.from(slopes),
    climb,
    around: group(x.length, (add) =>
      a.forEach((n, e) => {
        add(n, e);
        add(b[e], e);
      })),
    grid: { ...inCells, x0, y0, cols, rows },
    dist: new Float64Array(x.length),
    prev: new Int32Array(x.length),
    seen: new Uint32Array(x.length),
    gen: 0,
  };
  dropIslands(streets, FOOT, FOOT);
  dropIslands(streets, WHEEL, WHEEL);
  dropIslands(streets, BIKE_AB, BIKE_BA);
  return streets;
}

const nodeAt = (s: Streets, n: number): P => [s.x[n], s.y[n]];

/**
 * Place un point sur la rue la plus proche ouverte à ce mode ; null s'il n'y en a pas à moins de 300 m. `nearest` : même une
 * allée, sans lui préférer une vraie rue (voir `pastAlley`).
 */
export function anchor(
  s: Streets,
  mode: keyof typeof MASK,
  p: Point,
  nearest = false,
): Anchor | null {
  const { start, items, x0, y0, cols, rows } = s.grid;
  const from = toXY(p.lat, p.lng);
  const cx = Math.floor(from[0] / CELL_M) - x0;
  const cy = Math.floor(from[1] / CELL_M) - y0;
  const mask = MASK[mode];
  let best: Anchor | null = null, street: Anchor | null = null;
  let max = MAX_ANCHOR_M; // au-delà, plus rien à trouver
  // Cases par anneaux autour du point : avant l'anneau r, tout ce qui est à moins de (r − 1) × 100 m a été vu.
  for (let r = 0; (r - 1) * CELL_M < max; r++) {
    for (let i = Math.max(0, cx - r); i <= Math.min(cols - 1, cx + r); i++) {
      for (let j = Math.max(0, cy - r); j <= Math.min(rows - 1, cy + r); j++) {
        if (Math.max(Math.abs(i - cx), Math.abs(j - cy)) < r) continue;
        const c = i * rows + j;
        for (let k = start[c]; k < start[c + 1]; k++) {
          const seg = items[k];
          if (!(s.access[seg] & mask)) continue;
          const { t, q, d } = project(
            from,
            nodeAt(s, s.a[seg]),
            nodeAt(s, s.b[seg]),
          );
          const alley = !nearest && s.access[seg] & ALLEY;
          const before: Anchor | null = alley ? best : street;
          if (d > max || (before && d >= before.d)) continue;
          const found = {
            p: { lat: p.lat, lng: p.lng },
            seg,
            at: t * s.len[seg],
            q,
            d,
          };
          if (!alley) street = found;
          if (!best || d < best.d) best = found;
          max = best === street ? best.d : pastAlley(best.d);
        }
      }
    }
  }
  return street && street.d <= max ? street : best;
}

// Écarts tolérés entre la rue où un lieu est placé et une voie plus proche. Un escalier : la précision des coordonnées. Un bout
// de chemin isolé : souvent un trottoir que la carte ne relie pas à sa rue (jusqu'à 3,1 m aux arrêts, le 24/12/2026).
const BARRED_GAP_M = 1, ISLAND_GAP_M = 5;
/** En fauteuil : rien n'indique d'obstacle entre ce lieu et la première voie praticable, allée comprise. */
export function verified(s: Streets, p: Point) {
  const wheel = anchor(s, "wheel", p, true);
  if (!wheel) return false;
  const closer = (mode: "way" | "barred") =>
    wheel.d - (anchor(s, mode, p, true)?.d ?? wheel.d);
  return closer("barred") <= BARRED_GAP_M && closer("way") <= ISLAND_GAP_M;
}

/** Droits à avoir pour suivre un tronçon de a vers b, et de b vers a ; `climb` : voir `Streets`, négatif à rebours. */
type Travel = { ab: number; ba: number; climb: number };
const reversed = ({ ab, ba, climb }: Travel): Travel => ({
  ab: ba,
  ba: ab,
  climb: -climb,
});
function travelOf(s: Streets, mode: Mode, backwards: boolean) {
  const [ab, ba] = mode === "bike"
    ? [BIKE_AB, BIKE_BA]
    : [MASK[mode], MASK[mode]];
  const travel = { ab, ba, climb: s.climb[mode] };
  return backwards ? reversed(travel) : travel;
}
/** Mètres équivalents à plat d'un mètre du tronçon, de a vers b (`ahead`) ou de b vers a. */
const rate = (s: Streets, seg: number, ahead: boolean, { climb }: Travel) =>
  1 + Math.max(0, (ahead ? climb : -climb) * s.slope[seg]);

/**
 * Bouts du tronçon que l'on peut rejoindre depuis un point, et leur distance (m). Avec `reversed` : les bouts d'où l'on
 * peut arriver au point. Un point placé juste sur un bout y est déjà, quel que soit le sens de la rue.
 */
function ends(s: Streets, { seg, at }: Anchor, travel: Travel) {
  const rest = s.len[seg] - at, right = s.access[seg];
  return [
    {
      node: s.a[seg],
      m: at * rate(s, seg, false, travel),
      open: at === 0 || right & travel.ba,
    },
    {
      node: s.b[seg],
      m: rest * rate(s, seg, true, travel),
      open: rest === 0 || right & travel.ab,
    },
  ].filter((e) => e.open);
}
const endsTo = (s: Streets, to: Anchor, travel: Travel) =>
  ends(s, to, reversed(travel));

// File de priorité (tas binaire) : distances et nœuds, réutilisée d'une recherche à l'autre.
const keys: number[] = [], queued: number[] = [];
function push(d: number, node: number) {
  let i = keys.push(d) - 1;
  queued.push(node);
  while (i) {
    const up = (i - 1) >> 1;
    if (keys[up] <= d) break;
    keys[i] = keys[up];
    queued[i] = queued[up];
    i = up;
  }
  keys[i] = d;
  queued[i] = node;
}
function pop() {
  const node = queued[0], d = keys.pop()!, last = queued.pop()!;
  const n = keys.length;
  if (!n) return node;
  let i = 0;
  for (let c = 1; c < n; c = 2 * i + 1) {
    if (c + 1 < n && keys[c + 1] < keys[c]) c++;
    if (keys[c] >= d) break;
    keys[i] = keys[c];
    queued[i] = queued[c];
    i = c;
  }
  keys[i] = d;
  queued[i] = last;
  return node;
}

/** Plus courts chemins (Dijkstra) depuis `from`, jusqu'à avoir atteint `to` ou `maxM` m. Résultat dans dist et prev. */
function search(
  s: Streets,
  from: Anchor,
  to: (Anchor | null)[],
  maxM: number,
  travel: Travel,
) {
  const { a, b, len, access, dist, prev, seen } = s;
  const { start, items } = s.around;
  const gen = ++s.gen, max = maxM - from.d;
  const goals = new Set(
    to.flatMap((t) => t ? endsTo(s, t, travel).map((e) => e.node) : []),
  );
  keys.length = queued.length = 0;
  const reach = (node: number, d: number, before: number) => {
    if (d > max || (seen[node] === gen && dist[node] <= d)) return;
    seen[node] = gen;
    dist[node] = d;
    prev[node] = before;
    push(d, node);
  };
  for (const e of ends(s, from, travel)) reach(e.node, e.m, -1);
  while (keys.length && goals.size) {
    const d = keys[0], node = pop();
    if (d > dist[node]) continue; // déjà atteint par un chemin plus court
    goals.delete(node);
    for (let k = start[node]; k < start[node + 1]; k++) {
      const e = items[k], forward = a[e] === node;
      if (access[e] & (forward ? travel.ab : travel.ba)) {
        const m = len[e] * rate(s, e, forward, travel);
        reach(forward ? b[e] : a[e], d + m, node);
      }
    }
  }
}

/** Après `search` : longueur totale jusqu'à `to` et dernier nœud franchi (-1 : aucun, même tronçon) ; null au-delà de `maxM`. */
function arrive(
  s: Streets,
  from: Anchor,
  to: Anchor,
  maxM: number,
  travel: Travel,
) {
  const options = endsTo(s, to, travel)
    .filter((e) => s.seen[e.node] === s.gen)
    .map((e) => ({ m: s.dist[e.node] + e.m, last: e.node }));
  const ahead = to.at - from.at;
  if (
    to.seg === from.seg &&
    (!ahead || s.access[to.seg] & (ahead > 0 ? travel.ab : travel.ba))
  ) {
    const m = Math.abs(ahead) * rate(s, to.seg, ahead > 0, travel);
    options.push({ m, last: -1 });
  }
  if (!options.length) return null;
  const { m, last } = options.reduce((x, y) => y.m < x.m ? y : x);
  const meters = from.d + m + to.d;
  return meters <= maxM ? { meters, last } : null;
}

/**
 * Mètres équivalents à plat par les rues de `from` à chaque point de `to`, écarts aux rues compris ; null au-delà de `maxM` ou
 * sans chemin. `backwards` : de chaque point vers `from`, ce qui diffère par les montées et, à vélo, par les sens uniques.
 */
export function distances(
  s: Streets,
  mode: Mode,
  from: Anchor,
  to: (Anchor | null)[],
  maxM: number,
  backwards = false,
): (number | null)[] {
  const travel = travelOf(s, mode, backwards);
  search(s, from, to, maxM, travel);
  return to.map((t) => t && (arrive(s, from, t, maxM, travel)?.meters ?? null));
}

/** Le trajet compté par `distances`, et sa vraie longueur ; null au-delà de `maxM` (équivalents à plat) ou sans chemin. */
export function route(
  s: Streets,
  mode: Mode,
  from: Anchor,
  to: Anchor,
  maxM: number,
): { meters: number; path: Point[] } | null {
  const travel = travelOf(s, mode, false);
  search(s, from, [to], maxM, travel);
  const end = arrive(s, from, to, maxM, travel);
  if (!end) return null;
  const pts = [to.q];
  for (let n = end.last; n >= 0; n = s.prev[n]) pts.push(nodeAt(s, n));
  pts.push(from.q);
  return {
    meters: pts.reduce(
      (m, p, i) => i ? m + gap(pts[i - 1], p) : m,
      from.d + to.d,
    ),
    path: [from.p, ...pts.reverse().map(toLatLng), to.p],
  };
}
