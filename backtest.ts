import type { Shape } from "./collector.ts";
import type { Db } from "./db.ts";
import { projectOnPath } from "./geoUtils.ts";
import { blendWithOptymo, stillDelay } from "./accuracy.ts";
import { emptyModel, loadArrivals, type Model, nextStopIndex, predict, trainModel } from "./predictor.ts";
import { findTrip, type Timetable } from "./timetable.ts";

const HORIZON_MS = 30 * 60_000;
const BUS_ON_SHAPE_M = 50;

export const bucketOf = (min: number) => (min <= 2 ? "0-2" : min <= 5 ? "3-5" : min <= 10 ? "6-10" : "11-30");

/** Heure de Paris ("07") d'un instant en ms : même découpage horaire pour Optymo et Optymouais. */
export const parisHour = (t: number) =>
  new Date(t).toLocaleString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", hourCycle: "h23" }).slice(0, 2);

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
 * Comme en direct, le modèle suit l'horaire théorique de la course (`findTrip`) et le départ d'un bus à l'arrêt est calé
 * sur l'annonce Optymo à son prochain arrêt (`stillDelay`), puis mêlé à l'annonce à l'arrêt visé (`blendWithOptymo`).
 */
export function backtest(db: Db, shapes: Map<string, Shape>, from: string, split: string, to: string, timetable: Timetable | null = null) {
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

  // Dernière page Optymo d'un arrêt vue au moment de la position (horodate en retard d'~1 min sur la collecte).
  const etasQuery = db.prepare(`
    SELECT eta_at FROM passages
    WHERE stop_code = ? AND fetched_at = (SELECT MAX(fetched_at) FROM passages WHERE stop_code = ? AND fetched_at <= ?) AND fetched_at > ?
      AND ligne = ? AND lower(destination) = lower(?) AND eta_at IS NOT NULL
    ORDER BY rank`);
  const etasAt = (stop: string, t: number, ligne: string, course: string) =>
    (etasQuery.all(stop, stop, new Date(t + 60_000).toISOString(), new Date(t - 3 * 60_000).toISOString(), ligne, course) as { eta_at: string }[])
      .map((r) => Date.parse(r.eta_at));

  const along = new Map<string, number | null>(); // cache projection "pupitre|t|shape"
  // Erreurs par modèle, par découpage ("all", délai, heure, ligne) puis par clé.
  const dims = ["all", "bucket", "hour", "ligne"] as const;
  const errors = Object.fromEntries(Object.keys(models).map((n) => [n, Object.fromEntries(dims.map((d) => [d, new Map<string, number[]>()]))]));
  const add = (m: Map<string, number[]>, k: string, v: number) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  for (const a of test) {
    const shape = shapes.get(a.shape_id);
    const list = positions.get(a.pupitre);
    // Suburbain exclu : Optymo n'y publie aucune annonce, la comparaison n'y aurait pas de sens.
    if (!shape || !list || shape.shape_id.startsWith("SN")) continue;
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
      const keys = { all: "all", bucket: bucketOf(Math.round((a.t - p.t) / 60_000)), hour: parisHour(p.t), ligne: shape.ligne };
      const prev = list[k - 1];
      const next = Math.min(nextStopIndex(shape, al), target);
      const still = prev?.course === p.course && prev.lat === p.lat && prev.lng === p.lng && next >= 0;
      for (const name of Object.keys(models)) {
        // La référence distance / vitesse reste brute : elle mesure l'apport de l'historique seul.
        const trip = name === "model" ? findTrip(timetable, shape, al, p.t) : null;
        const res = predict(models[name], shape, al, p.t, target, trip);
        if (!res) continue;
        const delay = still && name === "model"
          ? stillDelay(etasAt(shape.stops[next].code, p.t, shape.ligne, a.course), predict(models[name], shape, al, p.t, next, trip)!.eta)
          : 0;
        const eta = name === "model"
          ? blendWithOptymo(etasAt(a.stop_code, p.t, shape.ligne, a.course), res.eta + delay, p.t)
          : res.eta;
        for (const d of dims) add(errors[name][d], keys[d], (a.t - eta) / 60_000);
      }
    }
  }

  const rows = (d: (typeof dims)[number]) =>
    [...new Set([...errors.model[d].keys(), ...errors.baseline[d].keys()])]
      .sort((x, y) => x.localeCompare(y, "fr", { numeric: true }))
      .map((key) => ({ key, model: summarize(errors.model[d].get(key) ?? []), baseline: summarize(errors.baseline[d].get(key) ?? []) }));
  return {
    from, split, to, trainSegments: models.model.trainedOn, testArrivals: test.length,
    overall: rows("all")[0] ?? { key: "all", model: null, baseline: null },
    byBucket: rows("bucket"), byHour: rows("hour"), byLigne: rows("ligne"),
  };
}
