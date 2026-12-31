import { alignInOrder } from "../shared/accuracy.ts";
import { parisHour } from "./backtest.ts";
import type { Ranked } from "../shared/game.ts";
import type { Shape } from "./collector.ts";
import type { ArrivalRow } from "./predictor.ts";
import { serviceDays, type Timetable } from "./timetable.ts";

const MIN = 60_000, DAY = 24 * 60 * MIN;
const TOLERANCE_MS = 20 * MIN; // au-delà, on ne sait plus si c'est ce bus ou le suivant
const EARLY_MS = -MIN, LATE_MS = 5 * MIN;

/** Passages en avance, à l'heure et en retard, par jour (UTC), ligne et heure prévue (Paris). */
export type PunctualityRow = {
  day: string;
  ligne: string;
  hour: string;
  early: number;
  ok: number;
  late: number;
};

/**
 * Passages détectés comparés à l'horaire officiel, en urbain, sans le premier arrêt d'un tracé (départ non détecté) ni le
 * dernier (y arriver tôt ne gêne personne). Horaires et passages d'une ligne et destination à un arrêt sont associés dans
 * l'ordre : un passage manqué ne décale pas les suivants. Pas `delayIndex` (features.ts), qui prend la course la plus
 * proche : le 22/12/2026, 11,5 % de ses retards différaient de plus d'1 min du service voiture (`blockTrip`), 2,9 % ici.
 */
export function punctuality(
  arrivals: ArrivalRow[],
  shapes: Map<string, Shape>,
  timetable: Timetable | null,
): PunctualityRow[] {
  if (!timetable) return [];
  const trips = new Set(
    [...timetable.trips.values(), ...timetable.blocks].flat(),
  );
  const out: PunctualityRow[] = [];
  const urban = arrivals.filter((a) =>
    shapes.has(a.shape_id) && !a.shape_id.startsWith("SN")
  );
  // Jour par jour : l'alignement coûte horaires × passages.
  for (const [d, today] of Map.groupBy(urban, (a) => Math.floor(a.t / DAY))) {
    const from = d * DAY - TOLERANCE_MS, to = (d + 1) * DAY + TOLERANCE_MS;
    const keyOf = (ligne: string, course: string, stop: string) =>
      `${ligne}|${course.toLowerCase()}|${stop}`;
    const planned = new Map<string, Set<number>>();
    for (const { midnight, services } of serviceDays(timetable, from, to)) {
      for (const trip of trips) {
        if (!services.has(trip.service)) continue;
        for (const [stop, { arr }] of trip.times) {
          const t = midnight + arr * 1000,
            k = keyOf(trip.ligne, trip.course, stop);
          if (t < from || t > to) continue;
          (planned.get(k) ?? planned.set(k, new Set()).get(k)!).add(t);
        }
      }
    }
    const rows = new Map<string, PunctualityRow>();
    const byStop = Map.groupBy(
      today,
      (a) => keyOf(shapes.get(a.shape_id)!.ligne, a.course, a.stop_code),
    );
    for (const [k, passes] of byStop) {
      const times = [...planned.get(k) ?? []].sort((a, b) => a - b);
      passes.sort((a, b) => a.t - b.t);
      alignInOrder(times, passes.map((a) => a.t), () => TOLERANCE_MS)
        .forEach((i, j) => {
          const { ligne, stops } = shapes.get(passes[j].shape_id)!;
          const stop = passes[j].stop_code;
          if (i < 0 || stop === stops[0].code || stop === stops.at(-1)!.code) {
            return;
          }
          const hour = parisHour(times[i]), delay = passes[j].t - times[i];
          const key = `${ligne}|${hour}`;
          const row = rows.get(key) ?? rows.set(key, {
            day: new Date(d * DAY).toISOString().slice(0, 10),
            ligne,
            hour,
            early: 0,
            ok: 0,
            late: 0,
          }).get(key)!;
          row[delay < EARLY_MS ? "early" : delay > LATE_MS ? "late" : "ok"]++;
        });
    }
    out.push(...rows.values());
  }
  return out;
}

/** Une ligne, un jour. */
export type LineDay = Omit<PunctualityRow, "hour">;
export const USUAL_DAYS = 30;
const MIN_PASSES = 300; // par jour : la ligne 8 en a une centaine, et un hasard la mettrait première ou dernière

/** Passages à l'heure (`ok`) et total (`n`), du jour `from` au jour `to`, des lignes qui en ont assez pour être classées. */
export function busyLines(rows: LineDay[], from: string, to: string) {
  const inside = rows.filter((r) => r.day >= from && r.day <= to);
  const days = new Set(inside.map((r) => r.day)).size;
  return new Map(
    totalBy(inside, "ligne", ["early", "ok", "late"])
      .map(({ key, early, ok, late }) =>
        [key, { ok, n: early + ok + late }] as const
      )
      .filter(([, { n }]) => n >= MIN_PASSES * days),
  );
}

/**
 * Lignes de la plus en progrès à la moins, du jour `from` au jour `to` : part de bus à l'heure, moins celle des 30 jours d'avant.
 * Pas la part seule : la ligne 4 était première 8 des 9 jours du 22 au 31/12/2026 ; ainsi, les lignes 1, 2, 3 et 5 l'ont été.
 */
export function ranking(rows: LineDay[], from: string, to: string): Ranked[] {
  const start = Temporal.PlainDate.from(from);
  const usual = busyLines(
    rows,
    start.subtract({ days: USUAL_DAYS }).toString(),
    start.subtract({ days: 1 }).toString(),
  );
  return [...busyLines(rows, from, to)].flatMap(([ligne, { ok, n }]) => {
    const u = usual.get(ligne);
    return u ? [{ ligne, share: ok / n, usual: u.ok / u.n, n }] : [];
  }).sort((a, b) => (b.share - b.usual) - (a.share - a.usual));
}

/** Colonnes `cols` additionnées par valeur de `key`, dans l'ordre des clés. */
export function totalBy<K extends string, C extends string>(
  rows: (Record<K, string> & Record<C, number>)[],
  key: K,
  cols: C[],
) {
  return [...Map.groupBy(rows, (r) => r[key] as string)]
    .sort(([a], [b]) => a.localeCompare(b, "fr", { numeric: true }))
    .map(([k, group]) => ({
      key: k,
      ...Object.fromEntries(
        cols.map((c) => [c, group.reduce((s, r) => s + r[c], 0)]),
      ) as Record<C, number>,
    }));
}
