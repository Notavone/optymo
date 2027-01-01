import {
  haversineDistance,
  type Measured,
  passesOnPath,
  pointAt,
} from "./geoUtils.ts";

// Position estimée d'un bus entre deux relevés, le long du tracé affiché. Commun au serveur (server/main.ts) et au site
// (src/components/BusMarker.tsx), donc sans Deno.

/** Étape du trajet prévu d'un bus : distance (m) le long du tracé, heure (ms). */
export type Step = { along: number; at: number };

/**
 * Reporte un trajet du tracé d'Optymo (`from`, celui des prévisions) sur le tracé affiché (`to`). Chaque étape est projetée
 * sur le passage le plus proche de la même part du trajet : un tracé peut repasser par la même rue. Cette part seule se
 * trompait de 24 m (p90), contre 4 m avec la projection (lignes urbaines).
 */
export function onPath(steps: Step[], from: Measured, to: Measured): Step[] {
  const ratio = to.lengths.at(-1)! / (from.lengths.at(-1)! || 1);
  let min = 0; // la projection d'une étape peut tomber un peu avant la précédente : un bus ne recule pas
  return steps.map(({ along, at }) => {
    const gap = (x: { along: number }) => Math.abs(x.along - along * ratio);
    const near = passesOnPath(to.path, pointAt(from, along))
      .reduce((a, b) => gap(b) < gap(a) ? b : a);
    min = Math.max(min, near.along);
    return { along: min, at };
  });
}

/** Où le bus devrait être à `now` (ms). Avant la première étape ou après la dernière : à cette étape. */
export function alongAt(steps: Step[], now: number) {
  const i = steps.findIndex((s) => s.at > now);
  if (i <= 0) return steps.at(i)!.along;
  const a = steps[i - 1], b = steps[i];
  return a.along + (b.along - a.along) * (now - a.at) / (b.at - a.at);
}

const JUMP_M = 500; // au-delà, l'ancienne place était fausse : on ne raccorde pas (0,7 % des relevés d'un bus qui roule)
const EASE_MS = 1000; // 90 % de l'écart rattrapé en 2,3 s
// Un bus qui roule rattrape l'écart d'ici le relevé suivant (87 % en 30 s). En 2,3 s, il dépassait 150 km/h à 27 % des
// relevés, sans être mieux placé (erreur médiane 77 m, contre 76).
const CATCH_UP_MS = 15_000;

/** Ce qui reste d'un écart `dt` ms plus tard : il se résorbe en douceur. L'horloge de l'appareil peut reculer (`dt` < 0). */
export const fade = (gap: number, dt: number, ease = EASE_MS) =>
  gap * Math.exp(-Math.max(0, dt) / ease);

/**
 * Où afficher un bus estimé à `target`, `dt` ms après l'avoir affiché à `shown` alors que le même trajet le place à `was`.
 * Un bus qui roule (`moving`) rattrape l'écart qu'apporte un nouveau relevé en accélérant ou en ralentissant, sans reculer.
 * L'écart se mesure à `was` : mesuré à `target`, le bus traînait en permanence derrière son estimation (42 m).
 */
export function follow(
  shown: number,
  was: number,
  target: number,
  dt: number,
  moving: boolean,
) {
  const gap = was - shown;
  if (Math.abs(gap) > JUMP_M) return target;
  return moving
    ? Math.max(shown, target - fade(gap, dt, CATCH_UP_MS))
    : target - fade(gap, dt);
}

const AT_STOP_M = 30; // précision du GPS d'un bus à l'arrêt
/**
 * Place d'un bus parmi les arrêts de son tracé, pour l'affichage : `i` s'il est à moins de 30 m de l'arrêt i, `i - 0.5`
 * entre les arrêts i-1 et i. Avant le premier ou après le dernier : à cet arrêt.
 */
export function stopPosition(
  { stops }: { stops: { along: number }[] },
  along: number,
) {
  const near = stops.findIndex((s) => Math.abs(s.along - along) <= AT_STOP_M);
  if (near >= 0) return near;
  const next = stops.findIndex((s) => s.along > along);
  return next < 0 ? stops.length - 1 : Math.max(0, next - 0.5);
}

const AROUND_M = 500; // erreur p90 de la place d'un bus : 207 m en ville, 513 m pour un suburbain hors tracé
export const SURE_M = 200;
const SURE_ACCURACY_M = 100;
type LatLng = { lat: number; lng: number };
/**
 * Bus autour d'un passager, du plus proche au plus loin (`m` : distance). `sure` : le premier est presque sûrement le sien : il est
 * seul, tout près et situé sur son tracé, et la position du passager est précise (`accuracy`, en m).
 */
export function busesAround<B extends LatLng & { estimated: LatLng | null }>(
  me: LatLng,
  accuracy: number,
  buses: B[],
) {
  const found = buses.map((bus) => {
    const at = bus.estimated ?? bus;
    return { bus, m: haversineDistance(me.lat, me.lng, at.lat, at.lng) };
  }).filter((x) => x.m <= AROUND_M).sort((a, b) => a.m - b.m);
  const sure = found.length === 1 && found[0].bus.estimated !== null &&
    found[0].m <= SURE_M && accuracy <= SURE_ACCURACY_M;
  return { found, sure };
}

/** Vrai si un bus à `along` a passé l'arrêt `code` pour de bon : un tracé peut le desservir deux fois. */
export function hasPassed(
  stops: { code: string; along: number }[],
  code: string,
  along: number,
) {
  const last = stops.filter((s) => s.code === code).at(-1);
  return last !== undefined && last.along < along;
}
