// Petit réseau de neurones (deux couches cachées), écrit à la main comme ml.ts. En plus des variables numériques, il
// apprend un vecteur par identifiant (ligne, segment…), ce que les arbres de ml.ts ne font pas.
import { huberGrad, huberLoss, seeded } from "./ml.ts";

const H1 = 32, H2 = 16;

export type Nn = {
  // Variables centrées réduites. Constante à l'entraînement : scale = 0, elle est ignorée, sinon son poids jamais
  // appris (tiré au hasard) fausserait la prévision le jour où elle change. De même pour une valeur jamais manquante.
  mean: number[];
  scale: number[];
  missing: number[];
  vocab: Map<string, number>[]; // par colonne d'identifiants : rang de son vecteur ; 0 = inconnu
  dims: number[]; // taille des vecteurs de chaque colonne
  theta: Float64Array; // vecteurs, puis poids et biais des 3 couches ; vide = pas de correction
};
export const emptyNn = (): Nn => ({
  mean: [],
  scale: [],
  missing: [],
  vocab: [],
  dims: [],
  theta: new Float64Array(0),
});

/** Place de chaque bloc dans `theta`. */
function layoutOf({ mean, vocab, dims }: Nn) {
  let end = 0;
  const block = (size: number) => (end += size) - size;
  const emb = vocab.map((v, c) => block((v.size + 1) * dims[c]));
  const inputs = 2 * mean.length + dims.reduce((s, d) => s + d, 0);
  const w1 = block(H1 * inputs), b1 = block(H1);
  const w2 = block(H2 * H1), b2 = block(H2);
  const w3 = block(H2), b3 = block(1);
  return { emb, inputs, w1, b1, w2, b2, w3, b3, size: end };
}
const layouts = new WeakMap<Nn, ReturnType<typeof layoutOf>>();
const layout = (net: Nn) =>
  layouts.get(net) ?? layouts.set(net, layoutOf(net)).get(net)!;

// Tampons réutilisés : un backtest fait des millions de prévisions.
let a0 = new Float64Array(0);
const h1 = new Float64Array(H1), h2 = new Float64Array(H2);
const d1 = new Float64Array(H1), d2 = new Float64Array(H2);

export function predictNn(net: Nn, x: number[], ids: string[]) {
  const T = net.theta;
  if (!T.length) return 0;
  const L = layout(net), nf = net.mean.length;
  if (a0.length !== L.inputs) a0 = new Float64Array(L.inputs);
  for (let f = 0; f < nf; f++) {
    const nan = Number.isNaN(x[f]);
    a0[f] = nan
      ? 0
      : Math.max(-5, Math.min(5, (x[f] - net.mean[f]) * net.scale[f]));
    a0[nf + f] = nan ? net.missing[f] : 0;
  }
  for (let c = 0, k = 2 * nf; c < net.dims.length; c++) {
    const from = L.emb[c] + (net.vocab[c].get(ids[c]) ?? 0) * net.dims[c];
    for (let d = 0; d < net.dims[c]; d++) a0[k++] = T[from + d];
  }
  for (let j = 0; j < H1; j++) {
    let s = T[L.b1 + j];
    for (let i = 0, w = L.w1 + j * L.inputs; i < L.inputs; i++) {
      s += T[w + i] * a0[i];
    }
    h1[j] = s > 0 ? s : 0;
  }
  let y = T[L.b3];
  for (let j = 0; j < H2; j++) {
    let s = T[L.b2 + j];
    for (let i = 0, w = L.w2 + j * H1; i < H1; i++) s += T[w + i] * h1[i];
    h2[j] = s > 0 ? s : 0;
    y += T[L.w3 + j] * h2[j];
  }
  return y;
}

/**
 * Prévision, et ajout à `G` du gradient de la perte ; `slope` donne la dérivée de la perte selon la prévision.
 */
export function backprop(
  net: Nn,
  x: number[],
  ids: string[],
  slope: (out: number) => number,
  G: Float64Array,
) {
  const out = predictNn(net, x, ids); // remplit a0, h1 et h2
  const T = net.theta, L = layout(net), g = slope(out);
  G[L.b3] += g;
  d1.fill(0);
  for (let j = 0; j < H2; j++) {
    G[L.w3 + j] += g * h2[j];
    d2[j] = h2[j] > 0 ? g * T[L.w3 + j] : 0;
    if (!d2[j]) continue;
    G[L.b2 + j] += d2[j];
    for (let i = 0, w = L.w2 + j * H1; i < H1; i++) {
      G[w + i] += d2[j] * h1[i];
      if (h1[i] > 0) d1[i] += d2[j] * T[w + i];
    }
  }
  const firstId = 2 * net.mean.length;
  const place: number[] = []; // de chaque entrée venue d'un vecteur, dans theta
  net.dims.forEach((dim, c) => {
    const from = L.emb[c] + (net.vocab[c].get(ids[c]) ?? 0) * dim;
    for (let d = 0; d < dim; d++) place.push(from + d);
  });
  for (let j = 0; j < H1; j++) {
    if (!d1[j]) continue;
    G[L.b1 + j] += d1[j];
    const w = L.w1 + j * L.inputs;
    for (let i = 0; i < L.inputs; i++) G[w + i] += d1[j] * a0[i];
    for (let k = 0; k < place.length; k++) {
      G[place[k]] += d1[j] * T[w + firstId + k];
    }
  }
  return out;
}

/** Réseau neuf : échelles et identifiants des échantillons `rows`, poids au hasard, sortie nulle. */
export function initNn(
  X: number[][],
  ids: string[][],
  rows: number[],
  dims: number[],
  rand: () => number,
): Nn {
  const net = { ...emptyNn(), dims };
  for (let f = 0; f < X[rows[0]].length; f++) {
    let n = 0, sum = 0, sq = 0;
    for (const i of rows) {
      if (!Number.isNaN(X[i][f])) n++, sum += X[i][f];
    }
    const mean = n ? sum / n : 0;
    for (const i of rows) {
      if (!Number.isNaN(X[i][f])) sq += (X[i][f] - mean) ** 2;
    }
    const sd = Math.sqrt(sq / (n || 1));
    net.mean.push(mean);
    net.scale.push(sd > 1e-9 ? 1 / sd : 0);
    net.missing.push(n < rows.length ? 1 : 0);
  }
  net.vocab = dims.map((_, c) => {
    const v = new Map<string, number>();
    for (const i of rows) if (!v.has(ids[i][c])) v.set(ids[i][c], v.size + 1);
    return v;
  });
  const L = layoutOf(net);
  net.theta = new Float64Array(L.size);
  const fill = (from: number, to: number, r: number) => {
    for (let k = from; k < to; k++) net.theta[k] = (2 * rand() - 1) * r;
  };
  fill(0, L.w1, 0.1);
  fill(L.w1, L.b1, Math.sqrt(6 / (L.inputs + H1)));
  fill(L.w2, L.b2, Math.sqrt(6 / (H1 + H2)));
  return net;
}

const EPOCHS = 40, PATIENCE = 5, BATCH = 256;
const LR = 0.002, DECAY = 0.05; // pas d'Adam, et rappel des poids vers 0
const HIDE_ID = 0.1; // part des identifiants masqués : apprend le vecteur « inconnu »
const DELTA = 0.3, VALID_SHARE = 0.2; // comme ml.ts

/**
 * Apprend y à partir de X et des identifiants. `w`, `order` et validation comme `trainGbm` : les plus récents choisissent
 * l'époque gardée ; sans amélioration sur eux, le réseau reste vide (correction nulle).
 */
export function trainNn(
  X: number[][],
  ids: string[][],
  y: number[],
  w: number[],
  order: number[],
  dims: number[],
  seed = 12345,
) {
  const n = y.length;
  if (n < BATCH) {
    return { net: emptyNn(), epochs: 0, validLoss: null, baseLoss: null };
  }
  const byTime = [...Array(n).keys()].sort((a, b) => order[a] - order[b]);
  const nValid = Math.floor(n * VALID_SHARE);
  const train = byTime.slice(0, n - nValid), valid = byTime.slice(n - nValid);
  const rand = seeded(seed);
  const net = initNn(X, ids, train, dims, rand);
  const T = net.theta;
  const G = new Float64Array(T.length);
  const m = new Float64Array(T.length), v = new Float64Array(T.length);
  const validLossOf = () => {
    let s = 0, sw = 0;
    for (const i of valid) {
      s += w[i] * huberLoss(y[i] - predictNn(net, X[i], ids[i]), DELTA);
      sw += w[i];
    }
    return s / sw;
  };
  const baseLoss = validLossOf(); // sortie nulle au départ
  let best = baseLoss, epochs = 0, kept = new Float64Array(0), step = 0;
  for (let e = 1; e <= EPOCHS && e - epochs <= PATIENCE; e++) {
    for (let k = train.length - 1; k > 0; k--) {
      const r = Math.min(k, Math.floor(rand() * (k + 1)));
      [train[k], train[r]] = [train[r], train[k]];
    }
    for (let from = 0; from < train.length; from += BATCH) {
      const rows = train.slice(from, from + BATCH);
      const total = rows.reduce((s, i) => s + w[i], 0);
      G.fill(0);
      for (const i of rows) {
        const seen = ids[i].map((id) => rand() < HIDE_ID ? "" : id);
        backprop(
          net,
          X[i],
          seen,
          (out) => -huberGrad(y[i] - out, DELTA) * w[i] / total,
          G,
        );
      }
      step++;
      const c1 = 1 - 0.9 ** step, c2 = 1 - 0.999 ** step;
      for (let k = 0; k < T.length; k++) {
        m[k] += 0.1 * (G[k] - m[k]);
        v[k] += 0.001 * (G[k] * G[k] - v[k]);
        T[k] -= LR *
          (m[k] / c1 / (Math.sqrt(v[k] / c2) + 1e-8) + DECAY * T[k]);
      }
    }
    const loss = validLossOf();
    if (loss < best - 1e-6) [best, epochs, kept] = [loss, e, T.slice()];
  }
  return {
    net: epochs ? { ...net, theta: kept } : emptyNn(),
    epochs,
    validLoss: best,
    baseLoss,
  };
}
