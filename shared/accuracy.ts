const MIN = 60_000;

/**
 * Alignement global dans l'ordre de deux listes triées d'heures (ms) : chaque élément est associé au plus une fois et
 * les paires ne se croisent pas, car les bus d'une même ligne et destination ne se doublent pas. Une paire coûte
 * écart / tol(j) (≤ 1, sinon interdite), un élément laissé seul 0,5 : une paire n'est retenue que si elle vaut mieux
 * que deux orphelins. Renvoie, pour chaque b[j], l'indice de son associé dans `a`, ou -1.
 * Les appariements gloutons (le plus proche d'abord) prenaient l'annonce du bus suivant quand Optymo avait déjà retiré
 * un bus de sa liste (mesuré sur l'historique : 7 % d'erreurs sous 2 min, 1 % ainsi).
 */
export function alignInOrder(a: number[], b: number[], tol: (j: number) => number): number[] {
  const SKIP = 0.5;
  const cost = (i: number, j: number) => {
    const c = Math.abs(a[i] - b[j]) / tol(j);
    return c <= 1 ? c : Infinity;
  };
  const dp = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i + j) * SKIP));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + SKIP, dp[i][j - 1] + SKIP, dp[i - 1][j - 1] + cost(i - 1, j - 1));
    }
  }
  const out: number[] = new Array(b.length).fill(-1);
  for (let i = a.length, j = b.length; i > 0 && j > 0;) {
    if (dp[i][j] === dp[i - 1][j - 1] + cost(i - 1, j - 1)) out[--j] = --i;
    else if (dp[i][j] === dp[i - 1][j] + SKIP) i--;
    else j--;
  }
  return out;
}

/**
 * Annonce Optymo (ms) de chacun de nos bus à un arrêt : `etas` = annonces de la page pour une ligne et une destination,
 * `ours` = nos estimations pour tous les bus de cette ligne et destination qui vont y passer (null : bus ignoré),
 * vues à `now`. Tolérance 5 min + 30 % de l'horizon, calée sur l'historique. null : pas d'annonce pour ce bus
 * (Optymo l'a déjà retiré, ou l'omet).
 */
export function announcementsOf(etas: number[], ours: (number | null)[], now: number): (number | null)[] {
  const a = [...etas].sort((x, y) => x - y);
  const idx = ours.flatMap((x, i) => (x === null ? [] : [i])).sort((i, j) => ours[i]! - ours[j]!);
  const b = idx.map((i) => ours[i]!);
  const out: (number | null)[] = ours.map(() => null);
  alignInOrder(a, b, (j) => 5 * MIN + 0.3 * Math.max(0, b[j] - now)).forEach((k, j) => k >= 0 && (out[idx[j]] = a[k]));
  return out;
}

const STILL_TOLERANCE_MS = 3 * MIN; // calé sur l'historique : 2 min prend trop souvent le bus suivant

/**
 * Annonce (ms) d'un bus à l'arrêt, que notre modèle prévoit à `ours` à son prochain arrêt : la première qui ne tombe pas
 * plus de 3 min avant `ours`, parmi celles que `announcementsOf` n'attribue pas aux autres bus (`others` : nos
 * estimations des autres bus de la ligne et destination, vus à `now`). Le modèle ignore l'attente à l'horaire, donc
 * sa vraie annonce tombe souvent plus tard que `ours`, hors de la tolérance de `announcementsOf` (l'y soumettre
 * dégradait le p90 à 11-30 min de 4,9 à 8,3 min au backtest).
 */
export function announcementForStill(etas: number[], others: (number | null)[], ours: number, now: number) {
  const taken = new Set(announcementsOf(etas, others, now));
  return [...etas].sort((x, y) => x - y).find((e) => !taken.has(e) && e >= ours - STILL_TOLERANCE_MS) ?? null;
}

/**
 * Retard (ms, ≥ 0) à ajouter au départ d'un bus à l'arrêt, d'après son annonce Optymo `own` (`announcementForStill`) à son
 * prochain arrêt, où notre modèle le prévoit à `oursNext`. Il attend son horaire au terminus ou à un point de
 * régulation, que seul Optymo connaît ; le reste du trajet garde nos temps de parcours. Sans ce calage, l'attente manque
 * à toutes les prévisions lointaines (biais +7 min au-delà de 10 min pour un bus à l'arrêt).
 */
export const stillDelay = (own: number | null, oursNext: number) => Math.max(0, (own ?? oursNext) - oursNext);

const BLEND_AHEAD_MS = 5 * MIN; // en deçà, notre position GPS est plus sûre que l'annonce
const BLEND_WEIGHT = 0.3; // part de l'annonce, atteinte à 2 × BLEND_AHEAD_MS

/**
 * Notre estimation `ours` (ms) pour un bus vu à `t`, mêlée jusqu'à 30 % à son annonce Optymo à cet arrêt (`own`) :
 * nos erreurs (horaire ignoré) et celles d'Optymo (longs trajets) sont assez indépendantes pour se compenser en partie.
 * Seulement au-delà de 5 min, avec un poids qui monte de 0 à 30 % entre 5 et 10 min : appliqué d'un coup, il faisait
 * sauter l'heure affichée quand le bus franchissait les 5 min. Backtest sur 3 fenêtres : p90 meilleur partout à 6-10 et 11-30 min. Depuis que l'annonce
 * vient de `announcementsOf`, l'ancien plafond de 5 min d'écart est inutile (le retirer améliore un peu le p90).
 */
export function blendWithOptymo(own: number | null, ours: number, t: number) {
  if (own === null) return ours;
  const w = BLEND_WEIGHT * Math.max(0, Math.min(1, (ours - t) / BLEND_AHEAD_MS - 1));
  return ours + w * (own - ours);
}

const MAX_PAUSE_MS = 16 * MIN; // au-delà, l'annonce est presque toujours celle du bus suivant

/**
 * Heure retenue pour un bus vu à `t`, que notre modèle prévoit à `ours` à l'arrêt visé : départ calé sur son annonce à son
 * prochain arrêt s'il est à l'arrêt (`still`, sinon null), puis mêlée à son annonce à l'arrêt visé (`page`). Pour chaque
 * arrêt : `etas` = annonces de la page, `others` = nos estimations des autres bus de la ligne et destination.
 * Un retard de plus de 16 min est ignoré : Optymo a sans doute déjà retiré ce bus de la page.
 * Commun au direct et au backtest : la note porte sur la formule servie.
 */
export function withOptymo(
  ours: number,
  t: number,
  page: { etas: number[]; others: (number | null)[] },
  still: { ours: number; etas: number[]; others: (number | null)[] } | null,
) {
  const wait = still ? stillDelay(announcementForStill(still.etas, still.others, still.ours, t), still.ours) : 0;
  const delay = wait <= MAX_PAUSE_MS ? wait : 0;
  const own = announcementsOf(page.etas, [ours, ...page.others], t)[0];
  return { eta: blendWithOptymo(own, ours + delay, t), own, delay };
}

/**
 * Associe les annonces d'une page (même arrêt, ligne et destination, triées) aux passages détectés ensuite (triés), par
 * `alignInOrder` : un bus jamais annoncé (ça arrive chez Optymo) est sauté. Temps en ms epoch ; null = pas de passage
 * à moins de 30 min. Tolérance large exprès : la resserrer (3 min + 30 % de l'horizon) écartait 11 % des annonces à
 * 11-30 min et ramenait le p90 d'Optymo de 9 à 3 min, sans qu'on sache si c'était le mauvais bus ou une vraie grosse
 * erreur ; notre backtest, lui, ne censure rien.
 */
export const matchSnapshot = (etas: number[], arrivals: number[]): (number | null)[] =>
  alignInOrder(arrivals, etas, () => 30 * MIN).map((i) => (i >= 0 ? arrivals[i] : null));
