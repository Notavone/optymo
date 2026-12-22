import type { Shape } from "./collector.ts";
import { haversineDistance } from "./geoUtils.ts";

// Horaires théoriques Optymo (GTFS publié sur transport.data.gouv.fr). Le modèle de temps de parcours ignore l'horaire :
// un bus en avance attend au terminus et, en pratique, ne passe guère plus d'une minute en avance sur l'horaire ailleurs.

const GTFS_URL = "https://www.data.gouv.fr/api/1/datasets/r/797c424e-7d28-4e65-84f6-6677e47d8a6e";
const GTFS_FILE = "data/gtfs.zip";
const STOP_MATCH_M = 50; // arrêt GTFS -> notre arrêt (code `ar=`) le plus proche
const TRIP_MATCH_MS = 15 * 60_000; // écart maximal entre la position du bus et l'horaire de sa course

type StopTime = { arr: number; dep: number; first: boolean }; // secondes depuis minuit du jour de service
type GtfsTrip = { service: string; times: Map<string, StopTime> }; // code d'arrêt -> horaire
export type Timetable = {
  trips: Map<string, GtfsTrip[]>; // notre shape_id -> courses
  calendar: Record<string, string>[];
  dates: Record<string, string>[];
  active: Map<string, Set<string>>; // "20261221" -> services actifs (cache)
};
/** Course du jour, horaires en ms epoch. */
export type Trip = { times: Map<string, { arr: number; dep: number; first: boolean }> };

/** Contenu texte des fichiers d'un zip (méthodes stocké et deflate). shortcut: pas de zip64, inutile tant que le GTFS fait quelques Mo. */
async function unzip(buf: Uint8Array) {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let e = buf.length - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error("zip invalide");
  const out = new Map<string, string>();
  for (let k = 0, p = v.getUint32(e + 16, true); k < v.getUint16(e + 10, true); k++) {
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true), nameLen = v.getUint16(p + 28, true);
    const off = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen));
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    const data = buf.slice(start, start + size);
    if (method !== 0 && method !== 8) throw new Error(`zip : méthode ${method} non gérée`);
    const bytes = method === 0 ? data : new Uint8Array(
      await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer(),
    );
    out.set(name, new TextDecoder().decode(bytes));
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  return out;
}

/** CSV GTFS : guillemets sans guillemet échappé (suffisant pour ce flux). */
function csv(text: string) {
  const [head, ...rows] = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  const split = (l: string) => [...l.matchAll(/("([^"]*)"|[^,]*)(,|$)/g)].map((m) => m[2] ?? m[1]).slice(0, -1);
  const keys = split(head);
  return rows.map((r) => {
    const v = split(r);
    return Object.fromEntries(keys.map((k, i) => [k, v[i] ?? ""]));
  });
}

/** Relie les courses GTFS à nos tracés (même numéro, préfixe UN/UP de période) et à nos arrêts (au plus près). */
export async function parseGtfs(zip: Uint8Array, shapes: Map<string, Shape>, ourStops: { code: string; lat: number; lng: number }[]) {
  const f = await unzip(zip);
  const sec = (x: string) => x.split(":").reduce((s, n) => s * 60 + Number(n), 0);
  const stopCode = new Map<string, string>();
  for (const s of csv(f.get("stops.txt") ?? "")) {
    let best: string | null = null, bd = STOP_MATCH_M;
    for (const o of ourStops) {
      const d = haversineDistance(s.stop_lat, s.stop_lon, o.lat, o.lng);
      if (d < bd) [best, bd] = [o.code, d];
    }
    if (best) stopCode.set(s.stop_id, best);
  }
  const byId = new Map<string, { shape: string; trip: GtfsTrip }>();
  for (const t of csv(f.get("trips.txt") ?? "")) {
    const shape = shapes.has(t.shape_id) ? t.shape_id : `UN${t.shape_id.slice(2)}`;
    if (shapes.has(shape)) byId.set(t.trip_id, { shape, trip: { service: t.service_id, times: new Map() } });
  }
  for (const st of csv(f.get("stop_times.txt") ?? "")) {
    const t = byId.get(st.trip_id), code = stopCode.get(st.stop_id);
    if (!t || !code || !shapes.get(t.shape)!.stops.some((s) => s.code === code)) continue;
    t.trip.times.set(code, { arr: sec(st.arrival_time), dep: sec(st.departure_time), first: st.stop_sequence === "1" });
  }
  const trips = new Map<string, GtfsTrip[]>();
  for (const { shape, trip } of byId.values()) (trips.get(shape) ?? trips.set(shape, []).get(shape)!).push(trip);
  return { trips, calendar: csv(f.get("calendar.txt") ?? ""), dates: csv(f.get("calendar_dates.txt") ?? ""), active: new Map() } as Timetable;
}

/** Télécharge le GTFS (gardé dans data/ pour redémarrer sans réseau) et le relie à nos tracés ; null s'il n'y en a aucun. */
export async function loadTimetable(shapes: Map<string, Shape>, ourStops: { code: string; lat: number; lng: number }[]) {
  try {
    const res = await fetch(GTFS_URL, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const zip = new Uint8Array(await res.arrayBuffer());
    const timetable = await parseGtfs(zip, shapes, ourStops); // lu avant d'écrire : une page d'erreur n'écrase pas le bon fichier
    Deno.writeFileSync(GTFS_FILE, zip);
    return timetable;
  } catch (e) {
    console.error("GTFS :", (e as Error).message);
  }
  try {
    return await parseGtfs(Deno.readFileSync(GTFS_FILE), shapes, ourStops);
  } catch {
    return null;
  }
}

export function activeServices(tt: Timetable, date: Temporal.PlainDate) {
  const ymd = date.toString().replaceAll("-", "");
  if (!tt.active.has(ymd)) {
    const dow = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"][date.dayOfWeek - 1];
    const set = new Set(tt.calendar.filter((c) => c[dow] === "1" && c.start_date <= ymd && c.end_date >= ymd).map((c) => c.service_id));
    for (const d of tt.dates) if (d.date === ymd) d.exception_type === "1" ? set.add(d.service_id) : set.delete(d.service_id);
    tt.active.set(ymd, set);
  }
  return tt.active.get(ymd)!;
}

/**
 * Course théorique d'un bus à `along` m sur `shape` à `t` : celle du jour dont l'horaire à cette position est le plus proche
 * (au plus 15 min d'écart). Les jours de service d'hier et d'aujourd'hui sont essayés (horaires après minuit : "25:10:00").
 */
export function findTrip(tt: Timetable | null, shape: Shape, along: number, t: number): Trip | null {
  const trips = tt?.trips.get(shape.shape_id);
  if (!trips) return null;
  const stops = shape.stops;
  let i = -1;
  while (i + 1 < stops.length && stops[i + 1].along <= along) i++;
  const today = Temporal.Instant.fromEpochMilliseconds(t).toZonedDateTimeISO("Europe/Paris").toPlainDate();
  let best: Trip | null = null, bestGap = TRIP_MATCH_MS;
  for (const day of [today.subtract({ days: 1 }), today]) {
    // Origine des heures GTFS : midi moins 12 h (et non minuit, décalé d'une heure les jours de changement d'heure).
    const midnight = day.toZonedDateTime({ timeZone: "Europe/Paris", plainTime: "12:00" }).epochMilliseconds - 12 * 3600_000;
    const services = activeServices(tt!, day);
    for (const trip of trips) {
      if (!services.has(trip.service)) continue;
      // Horaire à la position du bus : interpolé entre les arrêts horaires qui l'encadrent (certains de nos arrêts n'en
      // ont pas), départ du terminus avant le premier.
      let ia = i, ib = i + 1;
      while (ia >= 0 && !trip.times.has(stops[ia].code)) ia--;
      while (ib < stops.length && !trip.times.has(stops[ib].code)) ib++;
      const a = ia >= 0 ? trip.times.get(stops[ia].code) : undefined, b = trip.times.get(stops[ib]?.code);
      const sched = a && b
        ? a.dep + (b.arr - a.dep) * (along - stops[ia].along) / (stops[ib].along - stops[ia].along || 1)
        : b?.first ? b.dep : a && ib === stops.length ? a.arr : null;
      if (sched === null) continue;
      const gap = Math.abs(t - (midnight + sched * 1000));
      if (gap < bestGap) {
        bestGap = gap;
        best = { times: new Map([...trip.times].map(([c, s]) => [c, { arr: midnight + s.arr * 1000, dep: midnight + s.dep * 1000, first: s.first }])) };
      }
    }
  }
  return best;
}
