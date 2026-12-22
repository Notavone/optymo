import { type Measured, passesOnPath, pointAt } from "./geoUtils.ts";

// Position estimée d'un bus entre deux relevés, le long du tracé affiché. Commun au serveur (main.ts) et au site
// (web/src/BusMarker.tsx), donc sans Deno.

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

const JUMP_M = 300; // au-delà de l'erreur habituelle (p90 : 273 m), l'ancienne place était fausse : on ne raccorde pas
const EASE_MS = 1000; // 90 % de l'écart rattrapé en 2,3 s

/** Ce qui reste d'un écart `dt` ms plus tard : il se résorbe en douceur. */
export const fade = (gap: number, dt: number) => gap * Math.exp(-dt / EASE_MS);

/**
 * Où afficher, `dt` ms plus tard, un bus affiché à `shown` et estimé à `target`. L'écart qu'apporte un nouveau relevé est
 * rattrapé en douceur. Un bus qui roule (`moving`) ne recule pas : il attend que son estimation le rejoigne.
 */
export function follow(
  shown: number,
  target: number,
  dt: number,
  moving: boolean,
) {
  const gap = target - shown;
  if (Math.abs(gap) > JUMP_M) return target;
  if (gap < 0 && moving) return shown;
  return target - fade(gap, dt);
}
