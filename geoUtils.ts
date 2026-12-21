import type { Arret, Coords } from "./types.ts";

export type PossibleCoord = number | string;

// Fonction pour calculer la distance entre deux points en utilisant la formule de Haversine
function haversineDistance(
  lat1: PossibleCoord,
  lng1: PossibleCoord,
  lat2: PossibleCoord,
  lng2: PossibleCoord,
) {
  // console.log(lat1, Number(lat1), lat2, Number(lat2), lng1, Number(lng1), lng2, Number(lng2));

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

// Fonction pour trouver le point le plus proche
function closestPoint(
  lat: PossibleCoord,
  lng: PossibleCoord,
  listePoints: Arret[],
  blackList: string[],
) {
  const rMax = 50;
  let pointLePlusProche = null;
  let distanceMin = Infinity;

  listePoints = [...listePoints].sort((a, b) => {
    const l1 = (a.lat.toString() + a.lng.toString()).length;
    const l2 = (b.lat.toString() + b.lng.toString()).length;
    return l1 - l2;
  });

  for (const point of listePoints) {
    const distance = haversineDistance(lat, lng, point.lat, point.lng);
    if (
      distance <= rMax && distance < distanceMin &&
      !blackList.includes(point.nom ?? "")
    ) {
      distanceMin = distance;
      pointLePlusProche = point;
    }
  }

  return pointLePlusProche;
}

function analyzeTrajectory(vehiclePath: Coords[], waypoints: Coords[], threshold = 30) {
  // Seuil en mètres pour considérer un point comme atteint
  const lastPosition = vehiclePath[vehiclePath.length - 1];

  // Identifier les points atteints
  const passed = [];
  const remaining = [];

  for (const point of waypoints) {
    // Est-ce qu'on est passé à proximité de ce point à un moment ?
    const wasPassed = vehiclePath.some((pos: Coords) => 
      haversineDistance(pos.lat, pos.lng, point.lat, point.lng) < threshold
    );

    if (wasPassed) {
      passed.push(point);
    } else {
      remaining.push(point);
    }
  }

  // Trouver le point le plus proche du véhicule actuellement
  let minDist = Infinity;
  let closestPoint = null;

  for (const point of waypoints) {
    const dist = haversineDistance(lastPosition.lat, lastPosition.lng, point.lat, point.lng);
    if (dist < minDist) {
      minDist = dist;
      closestPoint = point;
    }
  }

  return {
    passed,
    currentPosition: lastPosition,
    closestWaypoint: closestPoint,
    remaining
  };
}

// Projette un point sur un tracé : distance le long du tracé (m) et écart au tracé (m).
// shortcut: projection équirectangulaire locale, précise à l'échelle d'une ville.
function projectOnPath(path: Coords[], p: Coords) {
  const lat0 = Number(p.lat) * Math.PI / 180;
  const k = 6371e3 * Math.PI / 180;
  const xy = (c: Coords) => [Number(c.lng) * k * Math.cos(lat0), Number(c.lat) * k];
  const [px, py] = xy(p);
  let best = { along: 0, offset: Infinity };
  let cumul = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const [ax, ay] = xy(path[i]);
    const [bx, by] = xy(path[i + 1]);
    const dx = bx - ax, dy = by - ay;
    const len = Math.hypot(dx, dy);
    const t = len === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (len * len)));
    const offset = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (offset < best.offset) best = { along: cumul + t * len, offset };
    cumul += len;
  }
  return best;
}

export { analyzeTrajectory, closestPoint, haversineDistance, projectOnPath };
