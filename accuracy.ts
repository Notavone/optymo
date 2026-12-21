const MAX_ERR_MS = 30 * 60_000;
const STILL_TOLERANCE_MS = 3 * 60_000; // calé sur l'historique : 2 min prend trop souvent le bus suivant

/**
 * Annonce Optymo (ms, triées) à reprendre pour un bus à l'arrêt, dont notre modèle prévoit `ours` :
 * la première qui ne tombe pas plus de 3 min avant `ours`. Le modèle ignore l'horaire et suppose que le bus repart
 * aussitôt, donc le bus ne peut guère arriver plus tôt ; les annonces plus tôt sont celles des bus qui le précèdent.
 */
export const announcementForStill = (etas: number[], ours: number) => etas.find((e) => e >= ours - STILL_TOLERANCE_MS) ?? null;

/**
 * Retard (ms, ≥ 0) à ajouter au départ d'un bus à l'arrêt, d'après les annonces Optymo (`etas`) à son prochain arrêt,
 * où notre modèle le prévoit à `oursNext`. Il attend son horaire au terminus ou à un point de régulation, que seul
 * Optymo connaît ; le reste du trajet garde nos temps de parcours. Sans ce calage, l'attente manque à toutes les
 * prévisions lointaines (biais +7 min au-delà de 10 min pour un bus à l'arrêt).
 */
export const stillDelay = (etas: number[], oursNext: number) =>
  Math.max(0, (announcementForStill(etas, oursNext) ?? oursNext) - oursNext);

const BLEND_AHEAD_MS = 5 * 60_000; // en deçà, notre position GPS est plus sûre que l'annonce
const BLEND_TOL_MS = 5 * 60_000; // au-delà, l'annonce est sans doute celle d'un autre bus
const BLEND_WEIGHT = 0.7; // part de notre estimation

/**
 * Notre estimation `ours` (ms) pour un bus vu à `t`, mêlée à 30 % à l'annonce Optymo de ce bus à cet arrêt (`etas`) :
 * nos erreurs (horaire ignoré) et celles d'Optymo (longs trajets) sont assez indépendantes pour se compenser en partie.
 * Seulement au-delà de 5 min. Backtest sur 3 fenêtres : p90 meilleur partout à 6-10 et 11-30 min.
 */
export function blendWithOptymo(etas: number[], ours: number, t: number) {
  if (ours - t < BLEND_AHEAD_MS) return ours;
  const o = etas.reduce((best, e) => Math.abs(e - ours) < Math.abs(best - ours) ? e : best, Infinity);
  return Math.abs(o - ours) <= BLEND_TOL_MS ? BLEND_WEIGHT * ours + (1 - BLEND_WEIGHT) * o : ours;
}

/**
 * Associe les annonces d'une même page (même arrêt, ligne et destination, triées par rang)
 * aux arrivées détectées ensuite (triées), une arrivée par annonce, dans l'ordre.
 * Chaque annonce prend l'arrivée la plus proche de l'heure annoncée : un bus jamais annoncé
 * (ça arrive chez Optymo) est sauté au lieu de décaler toutes les associations.
 * Temps en ms epoch ; null = pas d'arrivée à moins de 30 min de l'heure annoncée.
 */
export function matchSnapshot(etas: number[], arrivals: number[]): (number | null)[] {
  let p = 0;
  return etas.map((eta) => {
    if (p >= arrivals.length) return null;
    let best = p;
    while (best + 1 < arrivals.length && Math.abs(arrivals[best + 1] - eta) <= Math.abs(arrivals[best] - eta)) best++;
    if (Math.abs(arrivals[best] - eta) > MAX_ERR_MS) return null;
    p = best + 1;
    return arrivals[best];
  });
}
