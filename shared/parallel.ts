// Lignes côte à côte sur les rues qu'elles partagent, comme sur un plan de métro. Affichage seulement ; importé par le site
// (src/components/LineLayer.tsx), donc sans dépendance ni Deno.

export type XY = [number, number];
type LatLng = { lat: number | string; lng: number | string };
/** Suite de sommets d'une ligne ; `slots[i]` : place entre `nodes[i]` et `nodes[i + 1]`. */
type Piece = { nodes: number[]; slots: Slot[] };
/** `at` : places à droite du milieu de la rue (négatif : à gauche) dans le sens de la suite ; `n` : lignes dans la rue. */
type Slot = { at: number; n: number };
export type Bundles = {
  nodes: { lat: number; lng: number }[];
  pieces: Map<string, Piece[]>;
};

const SAME_NODE_M = 1;
const ON_EDGE_M = 0.8; // deux tracés de la même rue, simplifiés chacun à 0,3 m près
const CELL_M = 25;
const CARRIAGEWAY_M = 25; // chaussées opposées d'un même boulevard
const MAX_BUNDLE = 5; // au-delà, les traits s'affinent pour que le faisceau ne s'élargisse plus
const RAMP_PX = 6; // demi-longueur du raccord quand une ligne change de place
const SHORT_PX = 10; // rue partagée trop courte à l'écran pour décaler les lignes

const KY = 111195;
const KX = KY * Math.cos(47.62 * Math.PI / 180);
const sub = (a: XY, b: XY): XY => [a[0] - b[0], a[1] - b[1]];
const len = (a: XY) => Math.hypot(a[0], a[1]);

class Grid<T> {
  readonly size: number;
  cells = new Map<string, T[]>();
  constructor(size: number) {
    this.size = size;
  }
  /** Cases touchées par le rectangle a-b élargi de `r`. */
  *keys(a: XY, b: XY, r: number) {
    const s = this.size, f = Math.floor;
    for (
      let x = f((Math.min(a[0], b[0]) - r) / s);
      x <= f((Math.max(a[0], b[0]) + r) / s);
      x++
    ) {
      for (
        let y = f((Math.min(a[1], b[1]) - r) / s);
        y <= f((Math.max(a[1], b[1]) + r) / s);
        y++
      ) yield `${x},${y}`;
    }
  }
  add(p: XY, v: T) {
    for (const k of this.keys(p, p, 0)) {
      const c = this.cells.get(k);
      if (c) c.push(v);
      else this.cells.set(k, [v]);
    }
  }
  *near(a: XY, b: XY, r: number) {
    for (const k of this.keys(a, b, r)) yield* this.cells.get(k) ?? [];
  }
}

type Edge = { a: number; b: number; l: number; lignes: Set<string> };

/** Rues communes (arêtes entre sommets partagés) et parcours de chaque tracé, en numéros de sommets. */
function network(lines: { ligne: string; path: LatLng[] }[]) {
  const xy: XY[] = [];
  const grid = new Grid<number>(CELL_M);
  const nodeAt = (p: XY) => {
    for (const n of grid.near(p, p, SAME_NODE_M)) {
      if (len(sub(xy[n], p)) <= SAME_NODE_M) return n;
    }
    grid.add(p, xy.push(p) - 1);
    return xy.length - 1;
  };
  const raw = lines.map((l) =>
    l.path.map((c) => nodeAt([Number(c.lng) * KX, Number(c.lat) * KY]))
  );
  const edges = new Map<string, Edge>();
  const walks = raw.map((nodes, i) => {
    const out = nodes.slice(0, 1);
    for (let j = 1; j < nodes.length; j++) {
      const a = xy[nodes[j - 1]], b = xy[nodes[j]], d = sub(b, a), l = len(d);
      if (!l) continue;
      // Sommets des autres tracés posés sur ce segment : c'est là que les rues communes commencent ou finissent.
      const on = new Map<number, number>();
      for (const n of grid.near(a, b, ON_EDGE_M)) {
        const v = sub(xy[n], a);
        const t = (v[0] * d[0] + v[1] * d[1]) / l;
        if (
          t > 0 && t < l && n !== nodes[j - 1] && n !== nodes[j] &&
          Math.abs(v[0] * d[1] - v[1] * d[0]) / l <= ON_EDGE_M
        ) on.set(n, t);
      }
      out.push(
        ...[...on].sort((p, q) => p[1] - q[1]).map(([n]) => n),
        nodes[j],
      );
    }
    for (let j = 1; j < out.length; j++) {
      const k = edgeKey(out[j - 1], out[j]);
      const e = edges.get(k);
      if (e) e.lignes.add(lines[i].ligne);
      else {
        const [a, b] = [out[j - 1], out[j]].sort((p, q) => p - q);
        edges.set(k, {
          a,
          b,
          l: len(sub(xy[b], xy[a])),
          lignes: new Set([lines[i].ligne]),
        });
      }
    }
    return out;
  });
  return { xy, edges, walks };
}
const edgeKey = (a: number, b: number) => a < b ? `${a}|${b}` : `${b}|${a}`;

const common = (e: Edge, f: Edge) => {
  let n = 0;
  for (const l of e.lignes) if (f.lignes.has(l)) n++;
  return n;
};

/** Sens commun des arêtes d'un même faisceau, sans quoi les lignes changeraient de côté en route (union-find avec parité). */
class Senses {
  parent = new Map<Edge, { to: Edge; flip: boolean }>();
  find(e: Edge): { to: Edge; flip: boolean } {
    const p = this.parent.get(e);
    if (!p) return { to: e, flip: false };
    const r = this.find(p.to);
    const out = { to: r.to, flip: p.flip !== r.flip };
    this.parent.set(e, out);
    return out;
  }
  join(e: Edge, f: Edge, flip: boolean) {
    const p = this.find(e), q = this.find(f);
    if (p.to !== q.to) {
      this.parent.set(p.to, { to: q.to, flip: (p.flip !== q.flip) !== flip });
    }
  }
}

/** Angle de `d` par rapport à la direction `ahead`, positif vers la gauche. */
const turn = (ahead: XY, d: XY) =>
  Math.atan2(
    ahead[0] * d[1] - ahead[1] * d[0],
    ahead[0] * d[0] + ahead[1] * d[1],
  );

/** Ordre de gauche à droite qui contredit le moins de votes (`left(p, q)` > 0 : p à gauche de q). */
function arrange(lignes: string[], left: (p: string, q: string) => number) {
  const order = lignes.sort((a, b) =>
    a.localeCompare(b, "fr", { numeric: true })
  );
  for (let again = true, pass = 0; again && pass < 20; pass++) {
    again = false;
    for (let i = 0; i < order.length; i++) {
      // Meilleure place de cette ligne, les autres ne bougeant pas.
      const l = order[i];
      let best = 0, to = i;
      for (const step of [-1, 1]) {
        for (
          let j = i + step, gain = 0;
          j >= 0 && j < order.length;
          j += step
        ) {
          gain += step < 0 ? left(l, order[j]) : left(order[j], l);
          if (gain > best) [best, to] = [gain, j];
        }
      }
      if (to !== i) {
        order.splice(i, 1);
        order.splice(to, 0, l);
        again = true;
      }
    }
  }
  return order;
}

/** Place de chaque ligne dans chaque rue. Les tracés d'une même ligne (aller, retour, variantes) partagent leur trait. */
export function bundle(lines: { ligne: string; path: LatLng[] }[]): Bundles {
  const { xy, edges, walks } = network(lines);
  const edge = (a: number, b: number) => edges.get(edgeKey(a, b))!;
  const senses = new Senses();
  const shared = [...edges.values()].filter((e) => e.lignes.size > 1);

  // Chaussées opposées d'abord : le même ordre de gauche à droite sur les deux.
  const mids = new Grid<{ e: Edge; p: XY }>(CELL_M);
  const dir = (e: Edge): XY => {
    const d = sub(xy[e.b], xy[e.a]);
    return [d[0] / e.l, d[1] / e.l];
  };
  for (const e of shared) {
    const n = Math.ceil(e.l / CELL_M), d = dir(e);
    for (let i = 0; i < n; i++) {
      const s = e.l * (i + 0.5) / n;
      const p: XY = [xy[e.a][0] + d[0] * s, xy[e.a][1] + d[1] * s];
      for (const o of mids.near(p, p, CARRIAGEWAY_M)) {
        const v = sub(o.p, p), dot = turnCos(d, dir(o.e));
        const side = Math.abs(v[0] * d[1] - v[1] * d[0]);
        if (
          o.e !== e && side > 2 && len(v) < CARRIAGEWAY_M &&
          Math.abs(dot) > 0.95 && common(e, o.e) > 1
        ) senses.join(e, o.e, dot < 0);
      }
      mids.add(p, { e, p });
    }
  }
  // Puis le long des tracés.
  const next = new Map<string, Set<number>>(); // ligne, sommet d'avant, sommet -> sommets suivants
  const follow = (l: string, a: number, b: number, c: number) => {
    const k = `${l}|${a}|${b}`;
    next.get(k)?.add(c) ?? next.set(k, new Set([c]));
  };
  walks.forEach((w, i) => {
    for (let j = 2; j < w.length; j++) {
      const [a, b, c] = [w[j - 2], w[j - 1], w[j]];
      if (a === c) continue;
      follow(lines[i].ligne, a, b, c);
      follow(lines[i].ligne, c, b, a);
      const e = edge(a, b), f = edge(b, c);
      if (common(e, f) > 1) senses.join(e, f, (a < b) !== (b < c));
    }
  });

  // Où deux lignes se séparent, celle qui part à gauche doit déjà être à gauche.
  type Group = { lignes: Set<string>; votes: Map<string, number> };
  const groups = new Map<Edge, Group>();
  for (const e of shared) {
    const { to, flip } = senses.find(e);
    if (!groups.has(to)) {
      groups.set(to, { lignes: new Set(), votes: new Map() });
    }
    const g = groups.get(to)!, ls = [...e.lignes];
    for (const l of ls) g.lignes.add(l);
    for (const [u, v, sign] of [[e.a, e.b, 1], [e.b, e.a, -1]]) {
      const ahead = sub(xy[v], xy[u]);
      const out = ls.map((l) => [...next.get(`${l}|${u}|${v}`) ?? []]);
      ls.forEach((p, i) => {
        ls.forEach((q, j) => {
          if (
            j <= i || !out[i].length || !out[j].length ||
            out[i].some((n) => out[j].includes(n))
          ) return;
          const mean = (ns: number[]) =>
            ns.reduce((s, n) => s + turn(ahead, sub(xy[n], xy[v])), 0) /
            ns.length;
          const vote = Math.sign(mean(out[i]) - mean(out[j])) * sign *
            (flip ? -1 : 1);
          g.votes.set(`${p}|${q}`, (g.votes.get(`${p}|${q}`) ?? 0) + vote);
        });
      });
    }
  }
  const orders = new Map(
    [...groups].map(([root, g]) => [
      root,
      arrange(
        [...g.lignes],
        (p, q) =>
          (g.votes.get(`${p}|${q}`) ?? 0) - (g.votes.get(`${q}|${p}`) ?? 0),
      ),
    ]),
  );
  const slot = (l: string, a: number, b: number): Slot => {
    const e = edge(a, b), n = e.lignes.size;
    if (n === 1) return { at: 0, n };
    const { to, flip } = senses.find(e);
    const rank = orders.get(to)!.filter((x) => e.lignes.has(x)).indexOf(l);
    return { at: (rank - (n - 1) / 2) * ((a < b) !== flip ? 1 : -1), n };
  };

  // Chaque rue une seule fois par ligne, en suites les plus longues possible.
  const pieces = new Map<string, Piece[]>();
  const drawn = new Set<string>();
  walks.forEach((w, i) => {
    const { ligne } = lines[i];
    if (!pieces.has(ligne)) pieces.set(ligne, []);
    let cur: Piece | null = null;
    for (let j = 1; j < w.length; j++) {
      const k = `${ligne}|${edgeKey(w[j - 1], w[j])}`;
      if (drawn.has(k)) {
        cur = null;
        continue;
      }
      drawn.add(k);
      if (!cur) pieces.get(ligne)!.push(cur = { nodes: [w[j - 1]], slots: [] });
      cur.nodes.push(w[j]);
      cur.slots.push(slot(ligne, w[j - 1], w[j]));
    }
  });
  return {
    nodes: xy.map(([x, y]) => ({ lat: y / KY, lng: x / KX })),
    pieces,
  };
}
const turnCos = (a: XY, b: XY) => a[0] * b[0] + a[1] * b[1];

/** Points gardés par Douglas-Peucker : sans eux, un petit virage décalé se replie sur lui-même. */
function kept(pts: XY[], tol: number) {
  const keep = new Set([0, pts.length - 1]);
  const todo: [number, number][] = [[0, pts.length - 1]];
  while (todo.length) {
    const [i, j] = todo.pop()!;
    const d = sub(pts[j], pts[i]), l = len(d);
    let far = tol, at = -1;
    for (let k = i + 1; k < j; k++) {
      const v = sub(pts[k], pts[i]);
      const t = l
        ? Math.max(0, Math.min(1, (v[0] * d[0] + v[1] * d[1]) / l ** 2))
        : 0;
      const e = Math.hypot(v[0] - t * d[0], v[1] - t * d[1]);
      if (e > far) [far, at] = [e, k];
    }
    if (at > 0) {
      keep.add(at);
      todo.push([i, at], [at, j]);
    }
  }
  return [...keep].sort((a, b) => a - b);
}

/**
 * Décale `pts` (pixels, y vers le bas) vers la droite de `shift[i]` pixels entre `pts[i]` et `pts[i + 1]`. Le raccord entre
 * deux décalages est progressif, et se fait du côté où il y a le moins de lignes (`n`). Renvoie aussi la position `s` de
 * chaque point le long du tracé, et le nombre de lignes à une position (`count`).
 */
export function offsetPath(pts: XY[], shift: number[], n: number[]) {
  const s = [0];
  for (let i = 1; i < pts.length; i++) {
    s.push(s[i - 1] + len(sub(pts[i], pts[i - 1])));
  }
  const total = s[s.length - 1];
  type Run = { from: number; to: number; px: number; n: number };
  let runs: Run[] = [];
  const add = (r: Run) => {
    const last = runs[runs.length - 1];
    if (last && last.px === r.px && last.n === r.n) last.to = r.to;
    else runs.push({ ...r });
  };
  shift.forEach((px, i) => add({ from: s[i], to: s[i + 1], px, n: n[i] }));
  // Un partage trop court à l'écran prend la place du plus long de ses voisins.
  while (runs.length > 1) {
    const size = (r?: Run) => r ? r.to - r.from : -1;
    const i = runs.reduce((m, r, k) => size(r) < size(runs[m]) ? k : m, 0);
    if (size(runs[i]) >= SHORT_PX) break;
    const by = size(runs[i - 1]) > size(runs[i + 1])
      ? runs[i - 1]
      : runs[i + 1];
    runs[i].px = by.px;
    runs[i].n = by.n;
    const old = runs;
    runs = [];
    old.forEach(add);
  }
  const cuts = runs.slice(1).map((r, i) => ({
    s: r.from + (r.n < runs[i].n ? RAMP_PX : r.n > runs[i].n ? -RAMP_PX : 0),
    n: r.n,
  }));
  const count = (x: number) =>
    cuts.reduce((m, c) => c.s <= x ? c.n : m, runs[0].n);
  const at = (x: number) => {
    let px = runs[0].px;
    cuts.forEach((c, i) => {
      const t = Math.max(0, Math.min(1, (x - c.s + RAMP_PX) / (2 * RAMP_PX)));
      px += t * (runs[i + 1].px - runs[i].px);
    });
    return px;
  };

  const marks = cuts.flatMap((c) => [c.s - RAMP_PX, c.s, c.s + RAMP_PX])
    .filter((x) => x > 0 && x < total);
  const line: { p: XY; s: number }[] = [];
  let m = 0;
  marks.sort((a, b) => a - b);
  for (const i of kept(pts, 0.5)) {
    const prev = line[line.length - 1];
    const from = prev && { ...prev };
    for (; from && m < marks.length && marks[m] < s[i]; m++) {
      const t = (marks[m] - from.s) / (s[i] - from.s);
      const d = sub(pts[i], from.p);
      line.push({
        p: [from.p[0] + t * d[0], from.p[1] + t * d[1]],
        s: marks[m],
      });
    }
    line.push({ p: pts[i], s: s[i] });
  }
  const pure = line.filter((v, i) => !i || len(sub(v.p, line[i - 1].p)) > 1e-6);
  if (pure.length < 2) {
    return { points: pure.map((v) => v.p), s: pure.map((v) => v.s), count };
  }
  const normals = pure.slice(1).map((v, i): XY => {
    const d = sub(v.p, pure[i].p), l = len(d);
    return [-d[1] / l, d[0] / l];
  });
  const points: XY[] = [], where: number[] = [];
  const push = (p: XY, x: number) => {
    points.push(p);
    where.push(x);
  };
  pure.forEach((v, i) => {
    const px = at(v.s);
    const a = normals[Math.max(0, i - 1)];
    const b = normals[Math.min(normals.length - 1, i)];
    const cos = turnCos(a, b);
    const move = (q: XY, k: number) =>
      push([v.p[0] + q[0] * k, v.p[1] + q[1] * k], v.s);
    if (cos < -0.2) { // virage de plus de 100° : biseau au lieu d'une pointe
      move(a, px);
      move(b, px);
    } else move([a[0] + b[0], a[1] + b[1]], px / (1 + cos));
  });
  // Intérieur d'un virage plus serré que le décalage : le morceau qui repart en arrière est réduit à un point.
  let j = 0;
  for (let i = 1; i < pure.length; i++) {
    const d = sub(pure[i].p, pure[i - 1].p);
    while (j + 1 < where.length && where[j + 1] <= pure[i - 1].s) j++;
    if (j + 1 >= points.length) break;
    if (turnCos(sub(points[j + 1], points[j]), d) < 0) {
      const mid: XY = [
        (points[j][0] + points[j + 1][0]) / 2,
        (points[j][1] + points[j + 1][1]) / 2,
      ];
      points[j] = mid;
      points[j + 1] = mid;
    }
  }
  return { points, s: where, count };
}

/** Largeur d'un trait selon le nombre de lignes dans la rue. */
export const strokeWidth = (n: number, width: number) =>
  n <= MAX_BUNDLE ? width : width * MAX_BUNDLE / n;

/**
 * Traits à dessiner à un zoom donné : `project` donne la position d'un point en pixels. Une ligne a un groupe de traits par
 * largeur.
 */
export function layout(
  { nodes, pieces }: Bundles,
  project: (p: { lat: number; lng: number }) => XY,
  width: number,
) {
  const px = nodes.map(project);
  const out: { ligne: string; width: number; parts: XY[][] }[] = [];
  for (const [ligne, list] of pieces) {
    const byWidth = new Map<number, XY[][]>();
    const ends = new Map<number, XY>(); // sommet -> où passe déjà cette ligne, pour y raccorder ses autres morceaux
    for (const { nodes: ns, slots } of list) {
      const pts = ns.map((n) => px[n]);
      const { points, s, count } = offsetPath(
        pts,
        slots.map((r) => r.at * strokeWidth(r.n, width)),
        slots.map((r) => r.n),
      );
      const first = ends.get(ns[0]), last = ends.get(ns[ns.length - 1]);
      let along = 0, k = 0;
      ns.forEach((n, i) => {
        if (i) along += len(sub(pts[i], pts[i - 1]));
        while (k < s.length - 1 && s[k + 1] <= along) k++;
        if (ends.has(n)) return;
        const gap = (s[k + 1] ?? s[k]) - s[k];
        const t = gap ? (along - s[k]) / gap : 0;
        const a = points[k], b = points[k + 1] ?? a;
        ends.set(n, [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
      });
      if (first) {
        points.unshift(first);
        s.unshift(0);
      }
      if (last) {
        points.push(last);
        s.push(s[s.length - 1]);
      }
      let n = -1, part: XY[] = [];
      points.forEach((p, i) => {
        const w = strokeWidth(count(s[i]), width);
        if (w !== n) {
          const start = part.length ? [part[part.length - 1]] : [];
          part = start;
          n = w;
          byWidth.get(w)?.push(part) ?? byWidth.set(w, [part]);
        }
        part.push(p);
      });
    }
    for (const [w, parts] of byWidth) {
      out.push({ ligne, width: w, parts: parts.filter((p) => p.length > 1) });
    }
  }
  return out;
}
