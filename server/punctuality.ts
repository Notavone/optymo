import { alignInOrder } from "../shared/accuracy.ts";
import { parisHour } from "./backtest.ts";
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
