import type { Shape } from "./collector.ts";
import type { Db } from "./db.ts";
import { projectOnPath } from "./geoUtils.ts";
import { emptyModel, loadArrivals, type Model, predict, trainModel } from "./predictor.ts";

const HORIZON_MS = 30 * 60_000;
const BUS_ON_SHAPE_M = 50;

export const bucketOf = (min: number) => (min <= 2 ? "0-2" : min <= 5 ? "3-5" : min <= 10 ? "6-10" : "11-30");

export function summarize(errs: number[]) {
  if (!errs.length) return null;
  const abs = errs.map(Math.abs).sort((a, b) => a - b);
  const q = (p: number) => abs[Math.min(abs.length - 1, Math.floor(p * abs.length))];
  return { n: errs.length, median: q(0.5), p90: q(0.9), bias: errs.reduce((s, e) => s + e, 0) / errs.length };
}

type Pos = { pupitre: string; course: string; t: number; lat: number; lng: number };

/**
 * Entraîne sur les passages avant `split`, puis rejoue les positions après `split` :
 * pour chaque passage réel, prédit l'arrivée depuis chaque position du même bus dans les 30 min précédentes
 * (même course, sans changement de course entre les deux). Erreur = réel - prévu, en minutes.
 */
export function backtest(db: Db, shapes: Map<string, Shape>, from: string, split: string, to: string) {
  const models: Record<string, Model> = {
    model: trainModel(loadArrivals(db, from, split), shapes),
    baseline: emptyModel(), // distance / vitesse fixe, pour mesurer l'apport de l'historique
  };
  const test = loadArrivals(db, split, to);
  const positions = new Map<string, Pos[]>();
  for (const p of db.prepare(
    `SELECT pupitre, course, horodate, lat, lng FROM positions WHERE horodate >= ? AND horodate < ? ORDER BY pupitre, horodate`,
  ).iterate(new Date(Date.parse(split) - HORIZON_MS).toISOString(), to) as Iterable<{ pupitre: string; course: string; horodate: string; lat: number; lng: number }>) {
    (positions.get(p.pupitre) ?? positions.set(p.pupitre, []).get(p.pupitre)!).push({ ...p, t: Date.parse(p.horodate) });
  }

  const along = new Map<string, number | null>(); // cache projection "pupitre|t|shape"
  const errors: Record<string, Map<string, number[]>> = { model: new Map(), baseline: new Map() };
  for (const a of test) {
    const shape = shapes.get(a.shape_id);
    const list = positions.get(a.pupitre);
    if (!shape || !list) continue;
    const target = shape.stops.findIndex((s) => s.code === a.stop_code);
    if (target < 0) continue;
    // Positions antérieures au passage, en remontant tant que la course ne change pas.
    let k = list.findLastIndex((p) => p.t < a.t);
    for (; k >= 0 && list[k].course === a.course && list[k].t >= Math.max(a.t - HORIZON_MS, Date.parse(split)); k--) {
      const p = list[k];
      const ck = `${p.pupitre}|${p.t}|${shape.shape_id}`;
      if (!along.has(ck)) {
        const pr = projectOnPath(shape.path, p);
        along.set(ck, pr.offset <= BUS_ON_SHAPE_M ? pr.along : null);
      }
      const al = along.get(ck);
      if (al === null || al === undefined) continue;
      // Horizon réel (et non prévu) : les deux modèles sont notés sur les mêmes cas.
      const b = bucketOf(Math.round((a.t - p.t) / 60_000));
      for (const name of Object.keys(models)) {
        const res = predict(models[name], shape, al, p.t, target);
        if (!res) continue;
        const m = errors[name];
        (m.get(b) ?? m.set(b, []).get(b)!).push((a.t - res.eta) / 60_000);
      }
    }
  }

  const buckets = ["0-2", "3-5", "6-10", "11-30"].map((key) => ({
    key,
    model: summarize(errors.model.get(key) ?? []),
    baseline: summarize(errors.baseline.get(key) ?? []),
  }));
  return { from, split, to, trainSegments: models.model.trainedOn, testArrivals: test.length, buckets };
}
