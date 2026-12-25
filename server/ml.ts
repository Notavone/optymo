// Gradient boosting d'arbres de régression (perte de Huber), écrit à la main : pas de dépendance, et le modèle (des
// tableaux de nombres) repasse du worker au thread principal par structured clone. Valeur manquante = NaN : chaque
// nœud apprend de quel côté l'envoyer.

/** Arbre à plat : nœud n feuille si f[n] < 0. Sinon x[f[n]] <= thr[n] (ou NaN et nanLeft[n]) va à left[n], le reste à right[n]. */
export type Tree = {
  f: number[];
  thr: number[];
  nanLeft: boolean[];
  left: number[];
  right: number[];
  value: number[];
};
export type Gbm = { lr: number; trees: Tree[] };
export const emptyGbm = (): Gbm => ({ lr: 0, trees: [] });

/**
 * Groupe (sur 4) du jour UTC de t. Pour entraîner une correction sans fuite, la prévision de base d'un échantillon vient
 * d'un modèle appris sans son groupe de jours : appris avec, il contient déjà la valeur à prévoir.
 */
export const FOLDS = 4;
export const dayFold = (t: number) => Math.floor(t / 86_400_000) % FOLDS;

export function predictGbm(m: Gbm, x: number[]) {
  let y = 0;
  for (const t of m.trees) {
    let n = 0;
    while (t.f[n] >= 0) {
      const v = x[t.f[n]];
      n = (Number.isNaN(v) ? t.nanLeft[n] : v <= t.thr[n])
        ? t.left[n]
        : t.right[n];
    }
    y += m.lr * t.value[n];
  }
  return y;
}

export type GbmParams = {
  trees: number; // maximum
  depth: number;
  lr: number;
  minLeaf: number; // poids minimal d'une feuille
  delta: number; // seuil de la perte de Huber (au-delà : perte linéaire, les valeurs aberrantes pèsent moins)
  lambda: number; // régularisation L2 des feuilles
  subsample: number; // part des lignes tirées pour chaque arbre
  patience: number; // arbres sans amélioration sur la validation avant d'arrêter
  validShare: number; // part des échantillons les plus récents gardée pour la validation
};
const DEFAULTS: GbmParams = {
  trees: 150,
  depth: 3,
  lr: 0.1,
  minLeaf: 30,
  delta: 0.3,
  lambda: 10,
  subsample: 0.6,
  patience: 20,
  validShare: 0.2,
};
const BINS = 32;

/**
 * Seuils (au plus BINS - 1) aux quantiles des valeurs connues d'une colonne, à mi-chemin entre deux valeurs distinctes :
 * posé sur la valeur, un seuil appris à l'horizon 0 envoyait déjà 0,1 min du côté de 5 min.
 */
function edgesOf(col: Float64Array) {
  const known = col.filter((v) => !Number.isNaN(v)).sort();
  const edges: number[] = [];
  let last: number | undefined;
  for (let b = 1; b < BINS; b++) {
    let k = Math.floor((b / BINS) * known.length);
    const v = known[k];
    if (v === last) continue;
    last = v;
    while (known[k] === v) k++;
    if (k < known.length) edges.push((v + known[k]) / 2);
  }
  return edges;
}
// Case 0 : NaN ; case k >= 1 : edges[k - 2] < v <= edges[k - 1] (la dernière case prend tout ce qui dépasse).
const binOf = (edges: number[], v: number) => {
  if (Number.isNaN(v)) return 0;
  let lo = 0, hi = edges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (edges[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo + 1;
};

/**
 * Tirages pseudo-aléatoires reproductibles dans [0, 1]. Math.imul garde le produit exact : un produit ordinaire dépasse
 * 2^53, perd ses chiffres de poids faible, et la suite bouclait après 16 404 tirages (un arbre en demande jusqu'à 80 000).
 */
export const seeded =
  (seed: number) =>
  () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) /
    0x7fffffff);

export const huberGrad = (r: number, d: number) => (r > d ? d : r < -d ? -d : r);
export const huberLoss = (
  r: number,
  d: number,
) => (Math.abs(r) <= d ? r * r / 2 : d * (Math.abs(r) - d / 2));

/**
 * Apprend y ≈ somme des arbres. `w` : poids des échantillons (récence). `order` : instant de chaque échantillon ; les plus
 * récents servent de validation pour choisir le nombre d'arbres (arrêt précoce), puis le modèle garde ce nombre d'arbres.
 * Sans amélioration dès le premier arbre, le modèle reste vide (correction nulle).
 */
export function trainGbm(
  X: number[][],
  y: number[],
  w: number[],
  order: number[],
  params: Partial<GbmParams> = {},
) {
  const p = { ...DEFAULTS, ...params };
  const n = y.length, nf = X[0]?.length ?? 0;
  const model: Gbm = { lr: p.lr, trees: [] };
  if (n < 2 * p.minLeaf || !nf) {
    return { model, validLoss: null, baseLoss: null };
  }
  const byTime = [...Array(n).keys()].sort((a, b) => order[a] - order[b]);
  const nValid = Math.floor(n * p.validShare);
  const train = byTime.slice(0, n - nValid), valid = byTime.slice(n - nValid);

  const edges: number[][] = [], bins: Uint8Array[] = [];
  for (let f = 0; f < nf; f++) {
    const col = Float64Array.from(train, (i) => X[i][f]);
    edges.push(edgesOf(col));
    bins.push(Uint8Array.from(X, (x) => binOf(edges[f], x[f])));
  }
  const F = new Float64Array(n); // prédiction courante
  const g = new Float64Array(n);
  const validLossOf = () => {
    let s = 0, sw = 0;
    for (const i of valid) {
      (s += w[i] * huberLoss(y[i] - F[i], p.delta)), (sw += w[i]);
    }
    return sw ? s / sw : 0;
  };
  const baseLoss = validLossOf();
  let best = baseLoss, bestTrees = 0;
  const rand = seeded(12345);

  for (let it = 0; it < p.trees && it - bestTrees < p.patience; it++) {
    for (const i of train) g[i] = huberGrad(y[i] - F[i], p.delta);
    const rows = train.filter(() => rand() < p.subsample);
    const tree: Tree = {
      f: [],
      thr: [],
      nanLeft: [],
      left: [],
      right: [],
      value: [],
    };
    const grow = (idx: number[], depth: number): number => {
      const node = tree.f.length;
      let S = 0, W = 0;
      for (const i of idx) (S += w[i] * g[i]), (W += w[i]);
      tree.f.push(-1),
        tree.thr.push(0),
        tree.nanLeft.push(false),
        tree.left.push(-1),
        tree.right.push(-1);
      tree.value.push(S / (W + p.lambda));
      if (depth >= p.depth || W < 2 * p.minLeaf) return node;
      const parent = S * S / (W + p.lambda);
      let bestGain = 1e-9, bf = -1, bk = 0, bNanLeft = false;
      const hs = new Float64Array(BINS + 1), hw = new Float64Array(BINS + 1);
      for (let f = 0; f < nf; f++) {
        hs.fill(0), hw.fill(0);
        const bf_ = bins[f];
        for (const i of idx) (hs[bf_[i]] += w[i] * g[i]), (hw[bf_[i]] += w[i]);
        let ls = 0, lw = 0;
        for (let k = 1; k < edges[f].length + 1; k++) {
          ls += hs[k], lw += hw[k];
          for (const nanLeft of [false, true]) {
            const L = ls + (nanLeft ? hs[0] : 0),
              LW = lw + (nanLeft ? hw[0] : 0);
            const R = S - L, RW = W - LW;
            if (LW < p.minLeaf || RW < p.minLeaf) continue;
            const gain = L * L / (LW + p.lambda) + R * R / (RW + p.lambda) -
              parent;
            if (gain > bestGain) {
              [bestGain, bf, bk, bNanLeft] = [gain, f, k, nanLeft];
            }
          }
        }
      }
      if (bf < 0) return node;
      const goLeft = (
        i: number,
      ) => (bins[bf][i] === 0 ? bNanLeft : bins[bf][i] <= bk);
      tree.f[node] = bf,
        tree.thr[node] = edges[bf][bk - 1],
        tree.nanLeft[node] = bNanLeft;
      tree.left[node] = grow(idx.filter(goLeft), depth + 1);
      tree.right[node] = grow(idx.filter((i) => !goLeft(i)), depth + 1);
      return node;
    };
    grow(rows, 0);
    model.trees.push(tree);
    const one = { lr: p.lr, trees: [tree] };
    for (let i = 0; i < n; i++) F[i] += predictGbm(one, X[i]);
    const loss = validLossOf();
    if (loss < best - 1e-6) [best, bestTrees] = [loss, model.trees.length];
  }
  model.trees.length = bestTrees;
  return { model, validLoss: best, baseLoss };
}
