const MAX_ERR_MS = 30 * 60_000;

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
