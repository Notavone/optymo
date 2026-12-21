const MAX_ERR_MS = 30 * 60_000;
const STILL_TOLERANCE_MS = 3 * 60_000; // calé sur l'historique : 2 min prend trop souvent le bus suivant

/**
 * Annonce Optymo (ms, triées) à reprendre pour un bus à l'arrêt, dont notre modèle prévoit `ours` :
 * la première qui ne tombe pas plus de 3 min avant `ours`. Le modèle ignore l'horaire et suppose que le bus repart
 * aussitôt, donc le bus ne peut guère arriver plus tôt ; les annonces plus tôt sont celles des bus qui le précèdent.
 */
export const announcementForStill = (etas: number[], ours: number) => etas.find((e) => e >= ours - STILL_TOLERANCE_MS) ?? null;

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
