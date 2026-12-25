import { alongAfter, AT_START_M, type Shape } from "./collector.ts";
import type { Db } from "./db.ts";
import { measure } from "../shared/geoUtils.ts";
import { nextTrip, shapeTo, type Timetable, type Trip } from "./timetable.ts";

// Modèle de temps de parcours par segment (arrêt -> arrêt suivant), appris sur les passages détectés de tous les tracés
// qui l'empruntent : 86 % des segments sont communs à plusieurs tracés, et c'est la même rue.
// Temps d'un segment = médiane du créneau (type de jour + heure), ramenée vers la médiane tous créneaux, elle-même ramenée
// vers distance / vitesse moyenne du tracé : chaque niveau pèse d'autant plus qu'il repose sur beaucoup d'observations.

const DEFAULT_SPEED = 18 / 3.6; // m/s
const MAX_SPEED = 70 / 3.6; // m/s
const MAX_SEGMENT_MS = 20 * 60_000; // au-delà : bus en pause, terminus, trou de données
const PRIOR_WEIGHT = 2; // poids (en observations) du niveau plus général vers lequel une médiane est ramenée
const MIN_FACTOR_SEG_N = 5; // segments assez observés pour mesurer l'effet réseau d'un créneau
const MIN_FACTOR_OBS = 30; // observations minimales d'un créneau pour lui donner un effet réseau (sinon ×1)

type Median = { median: number; n: number };
export type Model = {
  seg: Map<string, Median>; // "de|à" -> médiane ms
  segSlot: Map<string, Median>; // "de|à|créneau" -> médiane ms
  speed: Map<string, number>; // shape -> m/s
  slotFactor: Map<string, number>; // créneau -> médiane (temps observé / médiane tous créneaux du segment), sur tout le réseau
  trainedOn: number; // nombre de segments observés
};

/** Multiplicateur du temps du segment `i` -> `i + 1`, parcouru à partir de `start` (ms). */
export type SegmentFactor = (i: number, start: number) => number;

export const emptyModel = (): Model => ({
  seg: new Map(),
  segSlot: new Map(),
  speed: new Map(),
  slotFactor: new Map(),
  trainedOn: 0,
});

/** Jour férié français, calculé : `slotOf` est appelé partout, sans accès à la table `holidays`. */
export function isHoliday(d: Temporal.PlainDate) {
  if (
    ["01-01", "05-01", "05-08", "07-14", "08-15", "11-01", "11-11", "12-25"]
      .includes(d.toString().slice(5))
  ) return true;
  // Pâques par la formule de Gauss (1900-2099), puis lundi de Pâques, Ascension et lundi de Pentecôte.
  const a = d.year % 19,
    m = (19 * a + 24) % 30,
    w = (2 * (d.year % 4) + 4 * (d.year % 7) + 6 * m + 5) % 7;
  const late = w === 6 && (m === 29 || (m === 28 && a > 10)) ? 7 : 0;
  const easter = new Temporal.PlainDate(d.year, 3, 22).add({
    days: m + w - late,
  });
  return [1, 39, 50].includes(easter.until(d).days);
}

const slots = new Map<number, string>(); // heure epoch -> créneau (cache : appelé pour chaque segment prévu)
/** Créneau horaire en heure de Paris : "sem|07", "sam|07", "dim|07" (dimanches et jours fériés : même service Optymo). */
export function slotOf(t: number) {
  const h = Math.floor(t / 3600_000);
  let slot = slots.get(h);
  if (!slot) {
    const z = Temporal.Instant.fromEpochMilliseconds(h * 3600_000)
      .toZonedDateTimeISO("Europe/Paris");
    const day = z.dayOfWeek === 7 || isHoliday(z.toPlainDate())
      ? "dim"
      : z.dayOfWeek === 6
      ? "sam"
      : "sem";
    slots.set(h, slot = `${day}|${String(z.hour).padStart(2, "0")}`);
  }
  return slot;
}

export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2
    ? s[s.length >> 1]
    : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

export type ArrivalRow = {
  pupitre: string;
  course: string;
  shape_id: string;
  stop_code: string;
  t: number;
};

export type SegmentObs = {
  a: ArrivalRow;
  b: ArrivalRow;
  shape: Shape;
  i: number;
  dt: number;
  d: number;
};

/** Segments parcourus (arrêt -> arrêt suivant sur le tracé, même bus et course), à partir de passages triés par (pupitre, t). */
export function segmentsOf(
  arrivals: ArrivalRow[],
  shapes: Map<string, Shape>,
): SegmentObs[] {
  const out: SegmentObs[] = [];
  // Avant suburb.ts, un bus suburbain « passait » aux arrêts urbains voisins de sa route : ils couperaient un segment en deux.
  const codes = new Map(
    [...shapes].map(([id, s]) => [id, new Set(s.stops.map((x) => x.code))]),
  );
  const real = arrivals.filter((a) =>
    codes.get(a.shape_id)?.has(a.stop_code) ?? true
  );
  for (let k = 1; k < real.length; k++) {
    const a = real[k - 1], b = real[k];
    if (
      a.pupitre !== b.pupitre || a.course !== b.course ||
      a.shape_id !== b.shape_id
    ) continue;
    const dt = b.t - a.t;
    if (dt <= 0 || dt > MAX_SEGMENT_MS) continue;
    const shape = shapes.get(a.shape_id);
    if (!shape) continue;
    // Seuls les arrêts consécutifs sur le tracé forment un segment.
    const i = shape.stops.findIndex((s) => s.code === a.stop_code);
    if (i < 0 || shape.stops[i + 1]?.code !== b.stop_code) continue;
    const d = shape.stops[i + 1].along - shape.stops[i].along;
    if (d / (dt / 1000) > MAX_SPEED) continue; // impossible : tracé qui ne colle pas à la route réelle
    out.push({ a, b, shape, i, dt, d });
  }
  return out;
}

/** Apprend le modèle à partir de passages triés par (pupitre, t). */
export function trainModel(
  arrivals: ArrivalRow[],
  shapes: Map<string, Shape>,
): Model {
  const seg = new Map<string, number[]>();
  const segSlot = new Map<string, number[]>();
  const dist = new Map<string, { d: number; t: number }>();
  const push = (m: Map<string, number[]>, k: string, v: number) =>
    (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  const obs = segmentsOf(arrivals, shapes);
  for (const { a, b, dt, d } of obs) {
    const key = `${a.stop_code}|${b.stop_code}`;
    push(seg, key, dt);
    push(segSlot, `${key}|${slotOf(a.t)}`, dt);
    const s = dist.get(a.shape_id) ?? { d: 0, t: 0 };
    dist.set(a.shape_id, { d: s.d + d, t: s.t + dt });
  }
  const medians = (m: Map<string, number[]>) =>
    new Map([...m].map(([k, v]) => [k, { median: median(v), n: v.length }]));
  const segMed = medians(seg);
  // Effet réseau du créneau (les bus roulent ~10 % plus vite après 20 h) : la médiane tous créneaux d'un segment est
  // surtout faite de journée, et c'est elle qui sert quand le créneau est vide ou maigre (85 % des cas le soir).
  const ratios = new Map<string, number[]>();
  for (const { a, b, dt } of obs) {
    const all = segMed.get(`${a.stop_code}|${b.stop_code}`)!;
    if (all.n >= MIN_FACTOR_SEG_N) push(ratios, slotOf(a.t), dt / all.median);
  }
  return {
    seg: segMed,
    segSlot: medians(segSlot),
    slotFactor: new Map(
      [...ratios].filter(([, v]) => v.length >= MIN_FACTOR_OBS).map((
        [k, v],
      ) => [k, median(v)]),
    ),
    speed: new Map(
      [...dist].filter(([, v]) => v.t > 0).map((
        [k, v],
      ) => [k, v.d / (v.t / 1000)]),
    ),
    trainedOn: obs.length,
  };
}

/** Médiane ramenée vers `prior`, d'autant moins qu'elle repose sur beaucoup d'observations ; `prior` sans observation. */
const shrink = (m: Median | undefined, prior: number) =>
  m ? (m.n * m.median + PRIOR_WEIGHT * prior) / (m.n + PRIOR_WEIGHT) : prior;

/** Temps (ms) du segment `i` -> `i + 1` de `shape` au créneau `slot`, et s'il vient de l'historique. */
export function segmentTime(
  model: Model,
  shape: Shape,
  i: number,
  slot: string,
) {
  const stops = shape.stops;
  const key = `${stops[i].code}|${stops[i + 1].code}`;
  const prior = (stops[i + 1].along - stops[i].along) /
    (model.speed.get(shape.shape_id) ?? DEFAULT_SPEED) * 1000;
  const all = model.seg.get(key);
  const f = model.slotFactor.get(slot) ?? 1;
  return {
    ms: shrink(model.segSlot.get(`${key}|${slot}`), shrink(all, prior) * f),
    learned: !!all,
  };
}

export function loadArrivals(db: Db, from: string, to: string): ArrivalRow[] {
  return (db.prepare(
    `SELECT pupitre, course, shape_id, stop_code, arrived_at FROM arrivals
     WHERE arrived_at >= ? AND arrived_at < ? ORDER BY pupitre, arrived_at`,
  ).all(from, to) as {
    pupitre: string;
    course: string;
    shape_id: string;
    stop_code: string;
    arrived_at: string;
  }[])
    .map((r) => ({ ...r, t: Date.parse(r.arrived_at) }));
}

/** Indice du prochain arrêt sur le tracé (-1 si le bus a passé le dernier) : le premier strictement devant lui. */
export const nextStopIndex = (shape: Shape, along: number) =>
  shape.stops.findIndex((s) => s.along > along);

const AT_STOP_M = 30; // le GPS place souvent quelques mètres avant l'arrêt un bus qui y est
/**
 * Arrêt où lire l'annonce d'un bus immobile, -1 si aucun jusqu'à `target`. Celui où il se trouve est sauté : Optymo l'y a
 * déjà retiré de la liste, et on prenait l'annonce du bus suivant (10 min de trop sur une base de test).
 */
export const stillStopIndex = (shape: Shape, along: number, target: number) => {
  const next = nextStopIndex(shape, along + AT_STOP_M);
  return next <= target ? next : -1;
};

/**
 * Heures (ms) de passage d'un bus aux arrêts de `shape` déjà desservis, par code d'arrêt. `passes` (par heure) est remonté
 * tant qu'il remonte aussi le tracé : au-delà, c'est la course précédente. Un arrêt d'une autre variante est sauté.
 */
export function servedTimes(
  shape: Shape,
  along: number,
  course: string,
  passes: Pick<ArrivalRow, "course" | "stop_code" | "t">[],
) {
  const out = new Map<string, number>();
  let ahead = along + AT_STOP_M;
  for (const p of passes.toReversed()) {
    if (p.course !== course) break;
    const s = shape.stops.find((s) => s.code === p.stop_code);
    if (!s || out.has(s.code)) continue;
    if (s.along > ahead) break;
    out.set(s.code, p.t);
    ahead = s.along;
  }
  return out;
}

/**
 * Heure d'arrivée prévue (ms) à l'arrêt d'indice `target` de `shape`, pour un bus à `along` m le long du tracé à `t`.
 * Chaque segment prend le créneau de l'heure où le bus y sera, comme à l'apprentissage.
 * null si l'arrêt est déjà dépassé. `learned` = part des segments estimés à partir de l'historique.
 * `trip` (course théorique, `tripOn`) : le bus ne quitte pas le terminus avant l'heure. Retenir aussi les bus en avance
 * aux arrêts suivants aidait certaines heures mais en dégradait d'autres (backtest sur 3 fenêtres) : écarté.
 * `factor` (allure récente ou modèle ML, features.ts) multiplie le temps de chaque segment, selon son indice et son heure de départ prévue.
 */
export function predict(
  model: Model,
  shape: Shape,
  along: number,
  t: number,
  target: number,
  trip?: Pick<Trip, "times"> | null,
  factor?: SegmentFactor,
) {
  const stops = shape.stops;
  if (target < 0 || target >= stops.length || stops[target].along < along) {
    return null;
  }
  const speed = model.speed.get(shape.shape_id) ?? DEFAULT_SPEED;
  let learned = 0, segments = 0;
  const segTime = (i: number, start: number) => {
    const s = segmentTime(model, shape, i, slotOf(start));
    segments++;
    if (s.learned) learned++;
    return s.ms * (factor?.(i, start) ?? 1);
  };
  // Dernier arrêt franchi (ou -1 avant le premier arrêt).
  let i = -1;
  while (i + 1 < stops.length && stops[i + 1].along <= along) i++;
  if (i === target) return { eta: t, learned: 1 }; // à l'arrêt
  const hold = (j: number, eta: number) => {
    const s = trip?.times.get(stops[j].code);
    return s?.first ? Math.max(eta, s.dep) : eta;
  };
  let eta = i >= 0 && along - stops[i].along < AT_START_M ? hold(i, t) : t; // encore au terminus : attend son départ
  if (i < 0) eta += (stops[0].along - along) / speed * 1000;
  else {eta += ((stops[i + 1].along - along) /
      (stops[i + 1].along - stops[i].along || 1)) * segTime(i, eta);}
  eta = hold(i + 1, eta);
  for (let j = i + 1; j < target; j++) eta = hold(j + 1, eta + segTime(j, eta));
  return { eta, learned: segments ? learned / segments : 0 };
}

const TURN_MS = 60_000; // demi-tour d'un bus en retard sur son départ : 0, 2 et 3 min donnaient un p90 moins bon au rejeu
const LATE_MS = 15 * 60_000; // au-delà, un bus au terminus qui n'est pas parti a sans doute quitté le service
/**
 * Place d'un bus sur le tracé de sa course `run` (`blockTrip`) plutôt que sur celui où sa position l'a situé : les variantes
 * d'une ligne partagent un tronc commun, où la position ne les distingue pas (un bus vers Châtenois y était annoncé à
 * 1er RA, sur la branche Gare TGV). Sans `run` (bus très en retard), la destination affichée choisit la variante.
 * `served` : son dernier arrêt desservi. `located` tel quel s'il est loin de ce tracé.
 */
export function onOwnShape(
  tt: Timetable | null,
  located: { shape: Shape; along: number },
  run: Trip | null,
  shapes: Map<string, Shape>,
  bus: { lat: number; lng: number; course: string },
  served?: string,
) {
  const own = run
    ? shapes.get(run.gtfs.shape_id)
    : shapeTo(tt, shapes, located.shape, bus.course);
  if (!own || own.shape_id === located.shape.shape_id) return located;
  const along = alongAfter(
    own,
    bus,
    own.stops.find((s) => s.code === served)?.along,
  );
  return along === null ? located : { shape: own, along };
}

/**
 * Course qu'un bus fera après celle en cours, d'ordinaire le retour sur sa ligne ou une variante, et son départ prévu
 * (`from`, ms). Au bout de son tracé, le bus attend l'heure de cette course : sa pause (0 à 20 min selon le terminus et
 * l'heure) est donc celle de l'horaire, qu'un bus en retard écourte. null s'il rentre au dépôt ou si rien ne le dit.
 * `run` : sa course en cours (`blockTrip`). `located` : sa place sur son tracé (`onOwnShape`). Sans elle, c'est la course affichée
 * qui est attendue : au terminus, un bus qui affiche déjà le retour n'est souvent situé sur aucun tracé. `served` : le dernier
 * arrêt desservi sur cette course. Plus loin que le premier, le bus roule déjà, hors de son tracé : null, plutôt que de le
 * remettre au départ.
 */
export function returnTrip(
  model: Model,
  shapes: Map<string, Shape>,
  bus: { course: string; t: number; served?: string },
  run: Trip | null,
  located: { shape: Shape; along: number; trip: Trip | null } | null,
) {
  if (bus.course?.includes("/")) return null; // suburbain : voir `blockTrip`
  const trip = run ?? located?.trip;
  const shape = shapes.get(trip?.gtfs.shape_id ?? "");
  if (!trip || !shape) return null;
  const start = (x: Trip) => x.midnight + x.gtfs.dep * 1000;
  if (!located) {
    const waits = !bus.served || bus.served === shape.stops[0]?.code;
    return waits && start(trip) > bus.t - LATE_MS
      ? { trip, shape, from: Math.max(bus.t, start(trip)) }
      : null;
  }
  const next = nextTrip(trip);
  const back = shapes.get(next?.gtfs.shape_id ?? "");
  if (!next || !back || shape.shape_id !== located.shape.shape_id) return null;
  const { along } = located;
  const eta = predict(model, shape, along, bus.t, shape.stops.length - 1, trip)
    ?.eta ?? bus.t;
  // Le tracé peut finir après le dernier arrêt que nous connaissons (ligne 8, suburbain).
  const rest = measure(shape.path).lengths.at(-1)! -
    Math.max(along, shape.stops.at(-1)?.along ?? 0);
  const speed = model.speed.get(shape.shape_id) ?? DEFAULT_SPEED;
  return {
    trip: next,
    shape: back,
    from: Math.max(eta + rest / speed * 1000 + TURN_MS, start(next)),
  };
}

const AHEAD_MS = 2 * 60_000; // une position a jusqu'à 75 s quand le site la reçoit, et sert encore 15 s
/**
 * Trajet prévu d'un bus à `along` m le long du tracé à `t`, pour animer la carte : distance le long du tracé et heure (ms) de
 * chaque étape. Il passe à chaque arrêt à l'heure de `predict`, après avoir attendu son départ s'il est au terminus, puis
 * va au bout du tracé à sa vitesse moyenne. Coupé à 2 min : un bus dont on
 * a perdu le signal ne roule pas sans fin.
 */
export function timeline(
  model: Model,
  shape: Shape,
  along: number,
  t: number,
  trip?: Pick<Trip, "times"> | null,
  factor?: SegmentFactor,
) {
  const { stops } = shape;
  const until = t + AHEAD_MS;
  const eta = (k: number, trip?: Pick<Trip, "times"> | null) =>
    predict(model, shape, along, t, k, trip, factor)!.eta;
  const out = [{ along, at: t }];
  const next = nextStopIndex(shape, along);
  if (next >= 0) {
    const wait = eta(next, trip) - eta(next);
    if (wait > 0) out.push({ along, at: t + wait });
    for (let k = next; k < stops.length && out.at(-1)!.at < until; k++) {
      out.push({ along: stops[k].along, at: eta(k, trip) });
    }
  }
  const last = out.at(-1)!;
  if (last.at < until) {
    const end = measure(shape.path).lengths.at(-1)!;
    const speed = model.speed.get(shape.shape_id) ?? DEFAULT_SPEED;
    if (end > last.along) {
      out.push({ along: end, at: last.at + (end - last.along) / speed * 1000 });
    }
  }
  const b = out.at(-1)!, a = out.at(-2);
  if (a && b.at > until) {
    b.along = a.along +
      (b.along - a.along) * (until - a.at) / (b.at - a.at);
    b.at = until;
  }
  return out;
}
