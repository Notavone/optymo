import type { Coords } from "./types.ts";

export type PossibleCoord = number | string;

// Fonction pour calculer la distance entre deux points en utilisant la formule de Haversine
function haversineDistance(
  lat1: PossibleCoord,
  lng1: PossibleCoord,
  lat2: PossibleCoord,
  lng2: PossibleCoord,
) {
  const toRad = (deg: number) => deg * Math.PI / 180;

  const R = 6371e3; // Rayon de la Terre en mètres
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dlng = toRad(Number(lng2) - Number(lng1));
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(Number(lat1))) * Math.cos(toRad(Number(lat2))) *
      Math.sin(dlng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c; // Distance en mètres
}

const NEARBY_M = 50; // le tracé s'éloigne davantage puis revient : un autre passage
const GPS_NOISE_M = 20;

// Tous les passages d'un tracé au droit d'un point, dans l'ordre : distance le long du tracé (m) et écart au tracé (m).
// Un tracé qui repasse par la même rue (boucle, aller-retour) en a plusieurs, à l'imprécision du GPS près.
// shortcut: projection équirectangulaire locale, précise à l'échelle d'une ville.
function passesOnPath(path: Coords[], p: Coords) {
  const lat0 = Number(p.lat) * Math.PI / 180;
  const k = 6371e3 * Math.PI / 180;
  const xy = (
    c: Coords,
  ) => [Number(c.lng) * k * Math.cos(lat0), Number(c.lat) * k];
  const [px, py] = xy(p);
  if (path.length < 2) return [{ along: 0, offset: Infinity }];
  const all: { along: number; offset: number; start: number }[] = []; // start : écart au début du tronçon
  let cumul = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const [ax, ay] = xy(path[i]);
    const [bx, by] = xy(path[i + 1]);
    const dx = bx - ax, dy = by - ay;
    const len = Math.hypot(dx, dy);
    const t = len === 0 ? 0 : Math.max(
      0,
      Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (len * len)),
    );
    const offset = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    all.push({
      along: cumul + t * len,
      offset,
      start: Math.hypot(px - ax, py - ay),
    });
    cumul += len;
  }
  const best = Math.min(...all.map((x) => x.offset)) + GPS_NOISE_M;
  const reach = Math.max(NEARBY_M, best);
  const out: { along: number; offset: number }[] = [];
  let inside = false; // dans un passage en cours, placé au plus près du point
  for (const { along, offset, start } of all) {
    if (offset > reach) {
      inside = false;
      continue;
    }
    if (!inside || start > reach) out.push({ along, offset });
    else if (offset < out.at(-1)!.offset) {
      out[out.length - 1] = { along, offset };
    }
    inside = true;
  }
  return out.filter((x) => x.offset <= best);
}

// Projette un point sur un tracé : son passage le plus proche.
const projectOnPath = (path: Coords[], p: Coords) =>
  passesOnPath(path, p).reduce((a, b) => (b.offset < a.offset ? b : a));

/** Tracé et distance (m) de chacun de ses sommets depuis le départ. */
export type Measured = { path: Coords[]; lengths: number[] };
const measure = (path: Coords[]): Measured => {
  const lengths = [0];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    lengths.push(
      lengths[i - 1] + haversineDistance(a.lat, a.lng, b.lat, b.lng),
    );
  }
  return { path, lengths };
};

// Point à `along` m du départ, borné aux extrémités, et direction du tracé à cet endroit (degrés, 0 = nord, 90 = est).
function pointAt({ path, lengths }: Measured, along: number) {
  const found = lengths.findIndex((s) => s >= along);
  const i = found < 0 ? path.length - 1 : Math.max(1, found);
  const lat = Number(path[i - 1].lat), lng = Number(path[i - 1].lng);
  const dLat = Number(path[i].lat) - lat, dLng = Number(path[i].lng) - lng;
  const t = Math.max(
    0,
    Math.min(
      1,
      (along - lengths[i - 1]) / (lengths[i] - lengths[i - 1] || 1),
    ),
  );
  return {
    lat: lat + t * dLat,
    lng: lng + t * dLng,
    deg: Math.atan2(dLng * Math.cos(lat * Math.PI / 180), dLat) * 180 / Math.PI,
  };
}

// Partie d'un tracé qui passe par `points` dans l'ordre, du premier au dernier. S'il repasse au même endroit, on suit les
// points un à un depuis chaque passage du premier, et on garde la partie dont la longueur s'approche le plus de celle qui les
// relie. Si le tracé ne les suit pas, la ligne droite d'un point à l'autre.
function cutPath(m: Measured, points: Coords[]): Coords[] {
  const direct = measure(points).lengths.at(-1)!;
  let best: [number, number] | null = null, gap = Infinity;
  const [from, ...rest] = points.map((p) => passesOnPath(m.path, p));
  for (const { along: a } of from) {
    let b: number | undefined = a;
    for (const passes of rest) {
      b = passes.find((x) => b !== undefined && x.along > b)?.along;
    }
    if (b === undefined) continue;
    const d = Math.abs(b - a - direct);
    if (d < gap) [best, gap] = [[a, b], d];
  }
  if (!best) return points;
  const [a, b] = best;
  return [
    pointAt(m, a),
    ...m.path.filter((_, i) => m.lengths[i] > a && m.lengths[i] < b),
    pointAt(m, b),
  ].map(({ lat, lng }) => ({ lat, lng }));
}

export {
  cutPath,
  haversineDistance,
  measure,
  passesOnPath,
  pointAt,
  projectOnPath,
};
