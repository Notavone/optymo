import { haversineDistance, projectOnPath } from "../shared/geoUtils.ts";
import type { Coords } from "../shared/types.ts";

// Où les bus éteignent leur GPS le soir et le rallument le matin, loin de tout arrêt. Trouvés dans les positions du 21 au
// 24/12/2026. N'ajouter qu'un dépôt reconnu, partagé par plusieurs bus : ailleurs, un chauffeur peut garer son bus près de
// chez lui, et ce lieu ne doit figurer ni ici ni dans une réponse (`onDuty`). Pas non plus les terminus où un bus finit
// parfois sa journée (République, Gare TGV…), des voyageurs y attendent aussi.
const DEPOTS: Coords[] = [
  { lat: 47.6222, lng: 6.8566 }, // Belfort, Régie des Transports du Territoire de Belfort
  { lat: 47.6159, lng: 6.8508 }, // Belfort, Grand Bois
  { lat: 47.6149, lng: 6.8479 }, // Belfort, Grand Bois, plus à l'ouest
  { lat: 47.7076, lng: 6.9272 }, // Anjoutey, zone de la Charmotte
  { lat: 47.5037, lng: 6.8331 }, // Autocars Maron, au sud de Montbéliard
];
const DEPOT_M = 100;

export const inDepot = (p: Coords) =>
  DEPOTS.some((d) => haversineDistance(d.lat, d.lng, p.lat, p.lng) <= DEPOT_M);

const TWIN_M = 1000, TWIN_M_S = 25; // 90 km/h à vol d'oiseau : aucun bus ne les tient ; sous 1 km, l'heure (±15 s) fausse la vitesse

/**
 * Positions d'un numéro de bus sans celles d'un second véhicule garé au dépôt, qui émet sous le même numéro (246 et 234 en
 * décembre 2026) : le bus en service sautait au dépôt et en revenait toutes les 30 s.
 */
export const withoutTwin = <T extends Coords & { horodate: string }>(
  trail: T[],
) =>
  trail.filter((p) =>
    !inDepot(p) || !trail.some((q) => {
      const m = haversineDistance(p.lat, p.lng, q.lat, q.lng);
      const s = Math.abs(Date.parse(p.horodate) - Date.parse(q.horodate)) /
        1000;
      return m > TWIN_M && m > TWIN_M_S * s && !inDepot(q);
    })
  );

const ON_LINE_M = 50, STILL_M = 100;
const OFF_LINE_MS = 3 * 60_000;

/**
 * Le bus roule-t-il pour des voyageurs ? Sinon sa position reste sur le serveur : elle peut montrer où habite un chauffeur.
 * `trail` : ses positions de la dernière heure, la plus récente d'abord. `shapes` : les tracés de sa ligne, parfois aucun (84).
 * Oui s'il a bougé depuis une heure (ou depuis l'allumage du GPS) et s'il est sur sa ligne ou l'a quittée depuis moins de
 * 3 min ; sans tracé, s'il a bougé depuis 3 min. Du 22 au 24/12/2026, 0,3 % des positions en service sont cachées à tort.
 * shortcut: un bus garé à moins de 50 m de sa ligne reste visible une heure, à revoir avec l'horaire si cela arrive.
 */
export function onDuty(
  shapes: { path: Coords[] }[],
  trail: (Coords & { horodate: string })[],
  now: number,
) {
  const far = (p: Coords) =>
    haversineDistance(p.lat, p.lng, trail[0].lat, trail[0].lng) > STILL_M;
  const onLine = (p: Coords) =>
    shapes.some((s) => projectOnPath(s.path, p).offset <= ON_LINE_M);
  if (!trail.some(far)) return false;
  const recent = trail.filter((p) =>
    now - Date.parse(p.horodate) < OFF_LINE_MS
  );
  if (!shapes.length) return recent.some(far);
  return onLine(trail[0]) || recent.some(onLine);
}
