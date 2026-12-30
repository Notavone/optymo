import { alongAfter, type Shape } from "./collector.ts";
import type { Db } from "./db.ts";
import { withOptymo } from "../shared/accuracy.ts";
import { loadExternal } from "./external.ts";
import {
  type Ctx,
  delayIndex,
  mlFactor,
  mlSamples,
  nnFactor,
  paceFactor,
  paceIndex,
  paceObs,
  trainBusNn,
  trainMl,
} from "./features.ts";
import {
  emptyModel,
  loadArrivals,
  type Model,
  predict,
  type SegmentFactor,
  stillStopIndex,
  trainModel,
} from "./predictor.ts";
import { blockTrip, type Timetable, type Trip, tripOn } from "./timetable.ts";

const HORIZON_MS = 30 * 60_000;

export const bucketOf = (
  min: number,
) => (min <= 2 ? "0-2" : min <= 5 ? "3-5" : min <= 10 ? "6-10" : "11-30");

/** Heure de Paris ("07") d'un instant en ms : même découpage horaire pour Optymo et Optymouais. */
// Un seul formateur : toLocaleString avec options en recrée un à chaque appel (~0,15 ms, des secondes sur un backtest).
const PARIS_HOUR = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  hour: "2-digit",
  hourCycle: "h23",
});
export const parisHour = (t: number) => PARIS_HOUR.format(t).slice(0, 2);

export function summarize(errs: number[]) {
  if (!errs.length) return null;
  const abs = errs.map(Math.abs).sort((a, b) => a - b);
  const q = (p: number) =>
    abs[Math.min(abs.length - 1, Math.floor(p * abs.length))];
  const share = (ok: (e: number) => boolean) =>
    100 * errs.filter(ok).length / errs.length;
  return {
    n: errs.length,
    median: q(0.5),
    p90: q(0.9),
    bias: errs.reduce((s, e) => s + e, 0) / errs.length,
    within2: share((e) => Math.abs(e) <= 2), // % à 2 min près
    early: share((e) => e < -1), // % de bus passés plus d'1 min avant l'heure prévue : ratés en s'y fiant
  };
}

type Scored = Pick<
  NonNullable<ReturnType<typeof summarize>>,
  "n" | "within2"
>;
/**
 * Score de confiance d'une prévision : % de celles du modèle `name` justes à 2 min près, pour la même attente annoncée
 * (`byForecast` d'un backtest). null : au-delà de l'horizon du backtest, ou moins de 30 cas.
 */
export function confidenceAt(
  rows: { key: string; model: Scored | null; ml: Scored | null }[],
  name: "model" | "ml",
  waitMs: number,
) {
  if (waitMs > HORIZON_MS) return null;
  const key = bucketOf(Math.round(waitMs / 60_000));
  const s = rows.find((r) => r.key === key)?.[name];
  return s && s.n >= 30 ? Math.round(s.within2) : null;
}

/** Rang du premier élément à partir duquel `reached` est vrai, dans une liste triée (sa longueur s'il n'y en a aucun). */
export function firstIndex<T>(list: T[], reached: (x: T) => boolean) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (reached(list[mid])) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

// Passages notés au plus, environ 300 000 prévisions : sans limite, 30 jours occupaient le worker plus de 10 min.
const MAX_TESTS = 10_000;

type Pos = {
  pupitre: string;
  ligne: string;
  course: string;
  t: number;
  fetched: number;
  lat: number;
  lng: number;
};

/**
 * Entraîne sur les passages avant `split`, puis rejoue les positions après `split` :
 * pour chaque passage réel, prédit l'arrivée depuis chaque position du même bus dans les 30 min précédentes
 * (même course, sans changement de course entre les deux). Erreur = réel - prévu, en minutes.
 * Comme en direct, le modèle suit l'allure récente des segments (`paceFactor`) et l'horaire de la course (`tripOn`), et le départ d'un bus à l'arrêt est calé
 * sur l'annonce Optymo à son prochain arrêt (`stillDelay`), puis mêlé à l'annonce à l'arrêt visé (`blendWithOptymo`).
 * L'annonce d'un bus est retrouvée comme en direct, en alignant la page sur tous les bus de la ligne (`announcementsOf`).
 * `ml` = le modèle de médianes corrigé par le modèle ML (features.ts) appris sur la même période, avec le même
 * post-traitement ; ses variables ne voient que les passages finis avant chaque position.
 * Au-delà de `MAX_TESTS` passages, une position sur n est notée, prise sur toute la période de test.
 * `byForecast` classe par attente prévue, et non réelle : un bus en avance tombe dans une tranche réelle plus courte, ce qui
 * suffit à rendre leur biais négatif (2026-12-26, 3-5 min : -0,23 par attente réelle, +0,19 par attente prévue).
 * `nn` = la même chose avec un réseau de neurones (nn.ts), pour comparaison : jamais servi en direct. `withNn` = false
 * l'omet, son entraînement est le plus long.
 */
export function backtest(
  db: Db,
  shapes: Map<string, Shape>,
  from: string,
  split: string,
  to: string,
  timetable: Timetable | null = null,
  withNn = true,
) {
  const trainArr = loadArrivals(db, from, split);
  const base = trainModel(trainArr, shapes);
  const ext = loadExternal(db, Date.parse(from));
  const now = Date.parse(split);
  const samples = mlSamples(trainArr, shapes, timetable, ext, now);
  const ml = trainMl(trainArr, shapes, timetable, ext, now, samples);
  const trained = withNn ? trainBusNn(samples) : null;
  const nets = trained?.map((r) => r.net) ?? [];
  const models: Record<string, Model> = {
    model: base,
    ml: base,
    ...(trained && { nn: base }),
    baseline: emptyModel(), // distance / vitesse fixe, pour mesurer l'apport de l'historique
  };
  const allArr = loadArrivals(db, from, to);
  const ctx: Ctx = {
    model: base,
    pace: paceIndex(paceObs(base, allArr, shapes).map((x) => x.obs)),
    delays: delayIndex(allArr, shapes, timetable),
    ext,
  };
  const test = allArr.filter((a) => a.t >= Date.parse(split));
  const positions = new Map<string, Pos[]>();
  for (
    const p of db.prepare(
      `SELECT pupitre, ligne, course, horodate, fetched_at, lat, lng FROM positions WHERE horodate >= ? AND horodate < ? ORDER BY pupitre, horodate`,
    ).iterate(
      new Date(Date.parse(split) - HORIZON_MS).toISOString(),
      to,
    ) as Iterable<
      {
        pupitre: string;
        ligne: string;
        course: string;
        horodate: string;
        fetched_at: string;
        lat: number;
        lng: number;
      }
    >
  ) {
    (positions.get(p.pupitre) ?? positions.set(p.pupitre, []).get(p.pupitre)!)
      .push({
        ...p,
        t: Date.parse(p.horodate),
        fetched: Date.parse(p.fetched_at),
      });
  }

  // Dernière page Optymo d'un arrêt lue quand la position a été collectée (de moins de 3 min, comme en direct).
  const etasQuery = db.prepare(`
    SELECT eta_at FROM passages
    WHERE stop_code = ? AND fetched_at = (SELECT MAX(fetched_at) FROM passages WHERE stop_code = ? AND fetched_at <= ?) AND fetched_at > ?
      AND ligne = ? AND lower(destination) = lower(?) AND eta_at IS NOT NULL
    ORDER BY rank`);
  const etasAt = (
    stop: string,
    fetched: number,
    ligne: string,
    course: string,
  ) =>
    (etasQuery.all(
      stop,
      stop,
      new Date(fetched).toISOString(),
      new Date(fetched - 3 * 60_000).toISOString(),
      ligne,
      course,
    ) as { eta_at: string }[])
      .map((r) => Date.parse(r.eta_at));

  const arrBy = Map.groupBy(allArr, (a) => a.pupitre);
  /** Passages du bus dans les `minutes` avant sa position `p`. */
  const passesBefore = (p: Pos, minutes: number) => {
    const list = arrBy.get(p.pupitre) ?? [];
    return list.slice(
      firstIndex(list, (a) => a.t > p.t - minutes * 60_000),
      firstIndex(list, (a) => a.t > p.t),
    );
  };
  const along = new Map<string, number | null>(); // cache projection "pupitre|t|shape"
  const alongOf = (p: Pos, shape: Shape) => {
    const ck = `${p.pupitre}|${p.t}|${shape.shape_id}`;
    if (!along.has(ck)) {
      // Dernier arrêt desservi, comme en direct (`locate` dans main.ts).
      const last = passesBefore(p, 20).findLast((a) => a.course === p.course);
      const after = last?.shape_id === shape.shape_id
        ? shape.stops.find((s) => s.code === last.stop_code)?.along
        : undefined;
      along.set(ck, alongAfter(shape, p, after));
    }
    return along.get(ck)!;
  };

  // Course de chaque bus, comme en direct (`runOf` dans main.ts) : ses passages de la dernière heure donnent son service.
  const runs = new Map<string, Trip | null>(); // "pupitre|t"
  const tripAt = (p: Pos, shape: Shape, al: number) => {
    const k = `${p.pupitre}|${p.t}`;
    if (!runs.has(k)) {
      runs.set(
        k,
        blockTrip(timetable, passesBefore(p, 60), p.course, p.t),
      );
    }
    return tripOn(timetable, runs.get(k)!, shape, al, p.t);
  };

  // Bus d'une ligne et destination vus à t (dernière position de moins de 5 min, comme en direct), placés sur le tracé de leur
  // prochain passage : l'annonce d'un bus se retrouve en alignant la page sur eux tous.
  const testBy = Map.groupBy(test, (a) => a.pupitre);
  const seenCache = new Map<
    string,
    { p: Pos; shape: Shape; al: number; trip: Trip | null }[]
  >();
  const seenAt = ({ t, ligne, course }: Pos) => {
    const key = `${t}|${ligne}|${course}`, known = seenCache.get(key);
    if (known) return known;
    const out = [];
    for (const [pupitre, list] of positions) {
      const p = list[firstIndex(list, (x) => x.t > t) - 1];
      if (
        !p || p.t <= t - 5 * 60_000 || p.ligne !== ligne || p.course !== course
      ) continue;
      const later = testBy.get(pupitre) ?? [];
      const next = later.slice(
        firstIndex(later, (a) => a.t >= p.t),
        firstIndex(later, (a) => a.t > p.t + HORIZON_MS),
      ).find((a) => a.course === course);
      const shape = shapes.get(next?.shape_id ?? "");
      const al = shape ? alongOf(p, shape) : null;
      if (shape && al !== null) {
        out.push({ p, shape, al, trip: tripAt(p, shape, al) });
      }
    }
    seenCache.set(key, out);
    return out;
  };
  // Nos estimations à l'arrêt `stop` pour les autres bus de la ligne et destination de `p` (null : n'y vont pas).
  const othersTo = (model: Model, stop: string, p: Pos) =>
    seenAt(p).filter((x) => x.p.pupitre !== p.pupitre).map((x) =>
      predict(
        model,
        x.shape,
        x.al,
        x.p.t,
        x.shape.stops.findIndex((s) => s.code === stop && s.along >= x.al),
        x.trip,
      )?.eta ?? null
    );
  // Facteur de chaque segment pour une position, gardé d'un arrêt visé à l'autre : les heures de passage aux segments
  // d'avant sont les mêmes. Un bus à la fois (`test` est trié par bus), pour la mémoire.
  let factors = new Map<string, SegmentFactor>(), factorsBus = "";
  const factorAt = (name: string, p: Pos, shape: Shape) => {
    if (factorsBus !== p.pupitre) {
      [factors, factorsBus] = [new Map(), p.pupitre];
    }
    const k = `${name}|${p.t}|${shape.shape_id}`, known = factors.get(k);
    if (known) return known;
    const bus = `${p.pupitre}|${p.course}`;
    const corrected = name === "ml"
      ? mlFactor(ml, ctx, shape, p.t, bus)
      : name === "nn"
      ? nnFactor(nets, ctx, shape, p.t, bus)
      : undefined;
    // Correction vide : le modèle de médianes à l'allure récente, comme en direct.
    const f = corrected ?? paceFactor(ctx.pace, shape, p.t);
    const seen: [start: number, factor: number][] = [];
    const kept: SegmentFactor = (i, start) => {
      if (seen[i]?.[0] !== start) seen[i] = [start, f(i, start)];
      return seen[i][1];
    };
    factors.set(k, kept);
    return kept;
  };
  // Erreurs par modèle, par découpage ("all", délai, heure, ligne) puis par clé.
  const dims = ["all", "bucket", "forecast", "hour", "ligne"] as const;
  const errors = Object.fromEntries(
    Object.keys(models).map((
      n,
    ) => [
      n,
      Object.fromEntries(dims.map((d) => [d, new Map<string, number[]>()])),
    ]),
  );
  const add = (m: Map<string, number[]>, k: string, v: number) =>
    (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  // Une position sur n, pas un passage sur n : deux passages éloignés n'ont aucune position en commun, et il fallait en
  // calculer 10 fois plus pour noter autant de cas (30 jours).
  const every = Math.ceil(test.length / MAX_TESTS);
  for (const a of test) {
    const shape = shapes.get(a.shape_id);
    const list = positions.get(a.pupitre);
    // Suburbain exclu : Optymo n'y publie aucune annonce, la comparaison n'y aurait pas de sens.
    if (!shape || !list || shape.shape_id.startsWith("SN")) continue;
    const target = shape.stops.findIndex((s) => s.code === a.stop_code);
    if (target < 0) continue;
    // Positions antérieures au passage, en remontant tant que la course ne change pas.
    let k = list.findLastIndex((p) => p.t < a.t);
    for (
      ;
      k >= 0 && list[k].course === a.course &&
      list[k].t >= Math.max(a.t - 2 * HORIZON_MS, Date.parse(split));
      k--
    ) {
      if (k % every) continue;
      const p = list[k];
      const al = alongOf(p, shape);
      if (al === null) continue;
      const scheduled = tripAt(p, shape, al);
      // Passé après plus de 30 min : compte seulement dans `forecast`, s'il était prévu avant. Sans ces retards, le biais de la
      // tranche 11-30 serait trop négatif. Les prévisions nettement plus longues sont écartées avant de lire les annonces.
      const far = a.t - p.t > HORIZON_MS;
      if (
        far &&
        (predict(base, shape, al, p.t, target, scheduled)?.eta ?? Infinity) >
          p.t + HORIZON_MS * 4 / 3
      ) continue;
      // Horizon réel (et non prévu) : les deux modèles sont notés sur les mêmes cas.
      const keys = {
        all: "all",
        bucket: bucketOf(Math.round((a.t - p.t) / 60_000)),
        hour: parisHour(p.t),
        ligne: shape.ligne,
      };
      const prev = list[k - 1];
      const next = stillStopIndex(shape, al, target);
      const still = prev?.course === p.course && prev.lat === p.lat &&
        prev.lng === p.lng && next >= 0;
      // Lues une fois pour tous les modèles : c'était un quart du temps de calcul.
      const code = shape.stops[next]?.code;
      const etas = etasAt(a.stop_code, p.fetched, shape.ligne, a.course);
      const etasNext = still
        ? etasAt(code, p.fetched, shape.ligne, a.course)
        : [];
      for (const name of Object.keys(models)) {
        // La référence distance / vitesse reste brute : elle mesure l'apport de l'historique seul.
        const trip = name !== "baseline" ? scheduled : null;
        const factor = name !== "baseline"
          ? factorAt(name, p, shape)
          : undefined;
        const res = predict(models[name], shape, al, p.t, target, trip, factor);
        if (!res) continue;
        let eta = res.eta;
        if (name !== "baseline") {
          eta = withOptymo(
            res.eta,
            p.t,
            { etas, others: othersTo(models[name], a.stop_code, p) },
            still
              ? {
                ours: predict(models[name], shape, al, p.t, next, trip, factor)!
                  .eta,
                etas: etasNext,
                others: othersTo(models[name], code, p),
              }
              : null,
          ).eta;
        }
        const err = (a.t - eta) / 60_000;
        if (eta - p.t <= HORIZON_MS) {
          const wait = bucketOf(Math.round((eta - p.t) / 60_000));
          add(errors[name].forecast, wait, err);
        }
        if (far) continue;
        for (const d of dims) {
          if (d !== "forecast") add(errors[name][d], keys[d], err);
        }
      }
    }
  }

  const names = Object.keys(models);
  const rows = (d: (typeof dims)[number]) =>
    [...new Set(names.flatMap((n) => [...errors[n][d].keys()]))]
      .sort((x, y) => x.localeCompare(y, "fr", { numeric: true }))
      .map((key) => ({
        key,
        ...Object.fromEntries(
          names.map((n) => [n, summarize(errors[n][d].get(key) ?? [])]),
        ),
      }));
  return {
    from,
    split,
    to,
    trainSegments: models.model.trainedOn,
    testArrivals: test.length,
    ml: {
      samples: ml.samples,
      trees: ml.gbm.trees.length,
      validLoss: ml.validLoss,
      baseLoss: ml.baseLoss,
    },
    nn: trained?.map(({ net: _, ...r }) => r) ?? null,
    overall: rows("all")[0] ??
      { key: "all", model: null, ml: null, nn: null, baseline: null },
    byBucket: rows("bucket"),
    byForecast: rows("forecast"),
    byHour: rows("hour"),
    byLigne: rows("ligne"),
  };
}
