import type { Shape } from "./collector.ts";
import { type Coords, isSubStop } from "../shared/types.ts";
import type { Departures, StopDepartures } from "../shared/departures.ts";
import { haversineDistance } from "../shared/geoUtils.ts";

// Horaires théoriques Optymo (GTFS publié sur transport.data.gouv.fr). Le modèle de temps de parcours ignore l'horaire :
// un bus en avance attend au terminus et, en pratique, ne passe guère plus d'une minute en avance sur l'horaire ailleurs.

const GTFS_URL =
  "https://www.data.gouv.fr/api/1/datasets/r/797c424e-7d28-4e65-84f6-6677e47d8a6e";
export const GTFS_FILE = "data/gtfs.zip";
const STOP_MATCH_M = 50; // arrêt GTFS -> notre arrêt (code `ar=`) le plus proche
const SAME_NAME_M = 200; // quai plus loin mais de même nom : le même arrêt pour un voyageur
export const TRIP_MATCH_MS = 15 * 60_000; // écart maximal entre la position du bus et l'horaire de sa course
const BLOCK_MATCH_MS = 8 * 60_000; // écart moyen maximal entre les passages d'un bus et son service voiture
const LATE_MATCH_MS = 25 * 60_000; // le même pour un bus très en retard, qui n'est jamais en avance de plus de EARLY_MS
const EARLY_MS = 3 * 60_000;

type StopTime = { arr: number; dep: number; first: boolean }; // secondes depuis minuit du jour de service
/** Accès en fauteuil selon le GTFS ; null : inconnu. */
export type Accessible = boolean | null;
const accessible = (v: string): Accessible =>
  v === "1" ? true : v === "2" ? false : null;
export type GtfsStop = {
  nom: string;
  lat: number;
  lng: number;
  code: string | null; // le nôtre (`ar=`), null s'il nous est inconnu
  // Notre arrêt de même nom à moins de SAME_NAME_M. Pour ce que lit un voyageur (`departures`, `stopAccess`), pas pour suivre les
  // bus : sans lui, République perdrait les lignes 1 et 2, dont le quai est à 89 m du point que nous lui connaissons.
  near?: string;
  accessible?: Accessible; // absent pour une station (regroupement de quais) : aucun bus ne s'y arrête
};
export type GtfsTrip = {
  id: string;
  ligne: string;
  trace: string; // tracé du GTFS, même s'il nous est inconnu
  // Tous les arrêts dans l'ordre, y compris ceux que nous ne connaissons pas : rang dans `stops`, arrivée, départ.
  seq: Int32Array;
  service: string;
  times: Map<string, StopTime>; // code d'arrêt -> horaire
  shape_id: string; // le nôtre, au numéro publié en dernier, "" s'il nous est inconnu
  course: string; // destination comme Optymo l'affiche (`courseName`)
  dep: number; // départ et fin de la course, même si nous ne connaissons pas ces arrêts
  end: number;
  accessible?: Accessible;
  next?: GtfsTrip; // course suivante du même bus, si nous en connaissons le tracé
};
export type Timetable = {
  stops: GtfsStop[];
  trips: Map<string, GtfsTrip[]>; // notre shape_id, même ancien -> courses
  blocks: GtfsTrip[][]; // services voiture : toutes les courses d'un bus dans la journée, dans l'ordre
  calendar: Record<string, string>[];
  dates: Record<string, string>[];
  active: Map<string, Set<string>>; // "20261221" -> services actifs (cache)
};
/** Course du jour, horaires en ms epoch. */
export type Trip = {
  times: Map<string, { arr: number; dep: number; first: boolean }>;
  gtfs: GtfsTrip;
  midnight: number; // origine des horaires du GTFS ce jour-là
};
const dated = (gtfs: GtfsTrip, midnight: number): Trip => ({
  times: new Map(
    [...gtfs.times].map(([c, s]) => [c, {
      arr: midnight + s.arr * 1000,
      dep: midnight + s.dep * 1000,
      first: s.first,
    }]),
  ),
  gtfs,
  midnight,
});
/** Course que le même bus fait ensuite : le retour, sur la variante de la ligne prévue. null s'il rentre au dépôt. */
export const nextTrip = ({ gtfs, midnight }: Trip) =>
  gtfs.next ? dated(gtfs.next, midnight) : null;

/**
 * Tracé de la ligne de `shape` qui mène à la destination affichée : `shape` s'il a des courses vers elle, sinon la variante
 * qui en a le plus. undefined si l'horaire ne connaît pas cette destination, ou en suburbain (voir `blockTrip`).
 */
export function shapeTo(
  tt: Timetable | null,
  shapes: Map<string, Shape>,
  shape: Shape,
  course: string,
) {
  if (course?.includes("/")) return undefined;
  const trips = (s: Shape) =>
    tt?.trips.get(s.shape_id)?.filter((x) => x.course === course).length ?? 0;
  if (trips(shape)) return shape;
  return [...shapes.values()]
    .filter((s) => s.ligne === shape.ligne && trips(s))
    .sort((a, b) => trips(b) - trips(a))[0];
}

/** Contenu texte des fichiers d'un zip (méthodes stocké et deflate). shortcut: pas de zip64, inutile tant que le GTFS fait quelques Mo. */
export async function unzip(buf: Uint8Array) {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let e = buf.length - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error("zip invalide");
  const out = new Map<string, string>();
  for (
    let k = 0, p = v.getUint32(e + 16, true);
    k < v.getUint16(e + 10, true);
    k++
  ) {
    const method = v.getUint16(p + 10, true),
      size = v.getUint32(p + 20, true),
      nameLen = v.getUint16(p + 28, true);
    const off = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(
      buf.subarray(p + 46, p + 46 + nameLen),
    );
    const start = off + 30 + v.getUint16(off + 26, true) +
      v.getUint16(off + 28, true);
    const data = buf.slice(start, start + size);
    if (method !== 0 && method !== 8) {
      throw new Error(`zip : méthode ${method} non gérée`);
    }
    const bytes = method === 0 ? data : new Uint8Array(
      await new Response(
        new Blob([data]).stream().pipeThrough(
          new DecompressionStream("deflate-raw"),
        ),
      ).arrayBuffer(),
    );
    out.set(name, new TextDecoder().decode(bytes));
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  return out;
}

/** CSV GTFS : guillemets sans guillemet échappé (suffisant pour ce flux). */
export function csv(text: string) {
  const [head, ...rows] = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  const split = (l: string) =>
    [...l.matchAll(/("([^"]*)"|[^,]*)(,|$)/g)].map((m) => m[2] ?? m[1]).slice(
      0,
      -1,
    );
  const keys = split(head);
  return rows.map((r) => {
    const v = split(r);
    return Object.fromEntries(keys.map((k, i) => [k, v[i] ?? ""]));
  });
}

export type OurStop = { code: string; lat: number; lng: number; nom?: string };
/** Nom réduit à ses lettres et chiffres : "Techn'Hom 1/UTBM" et "Techn'hom 1/UTBM" sont le même arrêt. */
const plain = (nom = "") =>
  nom.normalize("NFD").toLowerCase().replace(/[^a-z0-9]/g, "");

/** Code d'un arrêt suburbain, le même d'une version du GTFS à l'autre : aucun nom n'y est donné deux fois dans une commune. */
export const subCode = (nom: string, commune: string) =>
  `sub-${plain(nom)}-${plain(commune)}`;

/** Passages détectés par ligne, destination affichée et tracé. */
export type CourseCount = {
  ligne: string;
  course: string;
  shape_id: string;
  n: number;
};

/**
 * Destination d'un tracé comme Optymo l'affiche ("Valdoie" du GTFS -> "Valdoie Mairie", "Eloie" -> "Chaume") : celle de la
 * ligne qui ressemble à l'en-tête GTFS ou au dernier arrêt, et la plus vue sur ce tracé s'il y en a plusieurs (ligne 2 :
 * un même terminus s'affiche "Justice" ou "Hauts de Belfort" selon d'où vient le bus). À défaut, l'en-tête.
 */
export function courseName(
  shape: Shape,
  headsign: string,
  courses: CourseCount[],
) {
  if (shape.complete) return shape.ends.join("/"); // suburbain, comme le flux des bus : "Aéroparc/République"
  const norm = (x: string) =>
    x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const names = [headsign, shape.ends[1]].map(norm).filter(Boolean);
  const seen = (c: CourseCount) => c.shape_id === shape.shape_id ? c.n : 0;
  return courses.filter((c) => {
    const x = norm(c.course);
    return c.ligne === shape.ligne && x &&
      names.some((n) => n.includes(x) || x.includes(n));
  }).sort((a, b) => seen(b) - seen(a))[0]?.course ?? headsign;
}

/** Points des tracés du GTFS voulus (`shapes.txt`, déjà dans l'ordre). Sans `csv`, trop lent sur 257 000 lignes. */
export function gtfsPaths(text: string, wanted: (id: string) => boolean) {
  const out = new Map<string, { lat: number; lng: number }[]>();
  const [head, ...rows] = text.trim().split(/\r?\n/);
  const [id, lat, lng] = ["shape_id", "shape_pt_lat", "shape_pt_lon"].map((k) =>
    head.split(",").indexOf(k)
  );
  for (const row of rows) {
    const v = row.split(",");
    if (!wanted(v[id])) continue;
    (out.get(v[id]) ?? out.set(v[id], []).get(v[id])!)
      .push({ lat: Number(v[lat]), lng: Number(v[lng]) });
  }
  return out;
}

const SAME_DEG = 1e-5; // environ 1 m : Optymo arrondit à 6 décimales les points que le GTFS donne avec 8
const sameWay = (a: Coords[], b: Coords[]) =>
  a.length === b.length &&
  a.every((p, i) =>
    Math.abs(Number(p.lat) - Number(b[i].lat)) < SAME_DEG &&
    Math.abs(Number(p.lng) - Number(b[i].lng)) < SAME_DEG
  );

/** Arrêts du GTFS (`rows` : `stops.txt`), reliés aux nôtres au plus près. `rank` : stop_id -> rang dans `stops` et `rows`. */
export function gtfsStops(rows: Record<string, string>[], ourStops: OurStop[]) {
  const stops: GtfsStop[] = [];
  const rank = new Map<string, number>();
  const [sub, optymo] = [true, false].map((x) =>
    ourStops.filter((s) => isSubStop(s.code) === x)
  );
  const subCodes = new Set(sub.map((s) => s.code));
  const own = new Map(
    rows.map((s) => [s.stop_id, accessible(s.wheelchair_boarding)]),
  );
  for (const s of rows) {
    let best: string | null = null, bd = STOP_MATCH_M;
    let near: string | undefined, nd = SAME_NAME_M;
    const nom = plain(s.stop_name);
    for (const o of optymo) {
      const d = haversineDistance(s.stop_lat, s.stop_lon, o.lat, o.lng);
      if (d < bd) [best, bd] = [o.code, d];
      if (nom && d < nd && plain(o.nom) === nom) [near, nd] = [o.code, d];
    }
    const subbed = subCode(s.stop_name ?? "", s.city_name ?? "");
    if (!best && !near && subCodes.has(subbed)) best = subbed;
    rank.set(s.stop_id, stops.length);
    stops.push({
      nom: s.stop_name,
      lat: Number(s.stop_lat),
      lng: Number(s.stop_lon),
      code: best,
      near,
      // Sans indication, un quai prend celle de sa station (règle du GTFS).
      accessible: Number(s.location_type)
        ? undefined
        : own.get(s.stop_id) ?? own.get(s.parent_station) ?? null,
    });
  }
  return { stops, rank };
}

/**
 * Nos tracés, sous chacun de leurs numéros, pour un tracé du GTFS (`text` : `shapes.txt`). Optymo ne publie que les tracés du
 * jour et en change le numéro selon le service, pas le dessin (24 et 31 décembre 2026 : 569 courses) : c'est donc le dessin
 * qui relie, ou le numéro (préfixe UN/UP de période).
 */
export function shapeLinker(text: string, shapes: Map<string, Shape>) {
  const drawn = gtfsPaths(text, () => true);
  return (trace: string, ligne: string) => {
    const named = shapes.get(trace) ?? shapes.get(`UN${trace.slice(2)}`);
    const path = drawn.get(trace);
    // Le même numéro compte aussi : Optymo a pu modifier le tracé avant que le GTFS ne suive.
    return [...shapes.values()].filter((s) =>
      s === named || (path && s.ligne === ligne && sameWay(s.path, path))
    );
  };
}

/**
 * Relie les courses GTFS à nos arrêts et à nos tracés. `shapes` : du plus ancien au dernier publié, celui des bus en direct.
 */
export async function parseGtfs(
  zip: Uint8Array,
  shapes: Map<string, Shape>,
  ourStops: OurStop[],
  courses: CourseCount[] = [],
) {
  const f = await unzip(zip);
  const sec = (x: string) =>
    x.split(":").reduce((s, n) => s * 60 + Number(n), 0);
  const { stops, rank: stopRank } = gtfsStops(
    csv(f.get("stops.txt") ?? ""),
    ourStops,
  );
  const oursOf = shapeLinker(f.get("shapes.txt") ?? "", shapes);
  const ours = new Map<string, Shape[]>(); // tracé du GTFS -> les nôtres
  const byId = new Map<string, GtfsTrip>();
  const byBlock = new Map<string, GtfsTrip[]>();
  const seqs = new Map<string, { n: number; at: number[] }[]>();
  const names = new Map<string, string>(); // "tracé|en-tête" -> destination affichée
  for (const t of csv(f.get("trips.txt") ?? "")) {
    const same = ours.get(t.shape_id) ??
      ours.set(t.shape_id, oursOf(t.shape_id, t.route_id)).get(t.shape_id)!;
    const shape = same.at(-1), nk = `${t.shape_id}|${t.trip_headsign}`;
    if (shape && !names.has(nk)) {
      // Les passages déjà vus sous un autre numéro du même tracé comptent aussi.
      const seen = courses.map((c) =>
        same.some((s) => s.shape_id === c.shape_id)
          ? { ...c, shape_id: shape.shape_id }
          : c
      );
      names.set(nk, courseName(shape, t.trip_headsign, seen));
    }
    const trip: GtfsTrip = {
      id: t.trip_id,
      ligne: shape?.ligne ?? t.route_id, // `route_id` et non le nom : la ligne X s'appelle 55 chez Optymo
      trace: t.shape_id,
      seq: new Int32Array(),
      service: t.service_id,
      times: new Map(),
      shape_id: shape?.shape_id ?? "",
      course: names.get(nk) ?? t.trip_headsign,
      dep: Infinity,
      end: 0,
      accessible: accessible(t.wheelchair_accessible),
    };
    byId.set(t.trip_id, trip);
    if (!t.block_id) continue;
    const bk = `${t.service_id}|${t.block_id}`;
    (byBlock.get(bk) ?? byBlock.set(bk, []).get(bk)!).push(trip);
  }
  for (const st of csv(f.get("stop_times.txt") ?? "")) {
    const trip = byId.get(st.trip_id);
    if (!trip) continue;
    const arr = sec(st.arrival_time), dep = sec(st.departure_time);
    trip.dep = Math.min(trip.dep, dep);
    trip.end = Math.max(trip.end, arr);
    const rank = stopRank.get(st.stop_id);
    if (rank === undefined) continue;
    (seqs.get(st.trip_id) ?? seqs.set(st.trip_id, []).get(st.trip_id)!)
      .push({ n: Number(st.stop_sequence), at: [rank, arr, dep] });
    const shape = shapes.get(trip.shape_id);
    // Suburbain : même règle, et même premier passage, que ses arrêts (suburb.ts).
    const code = stops[rank].code ?? (shape?.complete && stops[rank].near);
    if (
      !code || !shape?.stops.some((s) => s.code === code) ||
      (shape.complete && trip.times.has(code))
    ) continue;
    trip.times.set(code, { arr, dep, first: st.stop_sequence === "1" });
  }
  for (const [id, seq] of seqs) {
    byId.get(id)!.seq = Int32Array.from(
      seq.sort((a, b) => a.n - b.n).flatMap((x) => x.at),
    );
  }
  const trips = new Map<string, GtfsTrip[]>();
  for (const trip of byId.values()) {
    for (const { shape_id } of ours.get(trip.trace)!) {
      (trips.get(shape_id) ?? trips.set(shape_id, []).get(shape_id)!)
        .push(trip);
    }
  }
  const blocks = [...byBlock.values()];
  for (const block of blocks) {
    block.sort((a, b) => a.dep - b.dep);
    block.forEach((trip, i) => {
      if (block[i + 1]?.shape_id) trip.next = block[i + 1];
    });
  }
  return {
    stops,
    trips,
    blocks,
    calendar: csv(f.get("calendar.txt") ?? ""),
    dates: csv(f.get("calendar_dates.txt") ?? ""),
    active: new Map(),
  } as Timetable;
}

/** Accès en fauteuil à chacun de nos arrêts : null si l'un de ses quais est inconnu ou s'ils ne disent pas tous la même chose. */
export function stopAccess(tt: Timetable) {
  const out = new Map<string, Accessible>();
  for (const { code: close, near, accessible } of tt.stops) {
    const code = close ?? near;
    if (!code || accessible === undefined) continue;
    const same = !out.has(code) || out.get(code) === accessible;
    out.set(code, same ? accessible : null);
  }
  return out;
}

/**
 * Télécharge le GTFS (gardé dans data/ pour redémarrer sans réseau) et le lit avec `parse` ; null s'il n'y en a aucun.
 * `parse` relit nos tracés en base : ils ont pu changer pendant le téléchargement.
 */
export async function loadTimetable(
  parse: (zip: Uint8Array) => Promise<Timetable>,
) {
  try {
    const res = await fetch(GTFS_URL, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const zip = new Uint8Array(await res.arrayBuffer());
    const timetable = await parse(zip); // lu avant d'écrire : une page d'erreur n'écrase pas le bon fichier
    Deno.writeFileSync(GTFS_FILE, zip);
    return timetable;
  } catch (e) {
    console.error("GTFS :", (e as Error).message);
  }
  try {
    return await parse(Deno.readFileSync(GTFS_FILE));
  } catch {
    return null;
  }
}

export function activeServices(tt: Timetable, date: Temporal.PlainDate) {
  const ymd = date.toString().replaceAll("-", "");
  if (!tt.active.has(ymd)) {
    const dow = [
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
    ][date.dayOfWeek - 1];
    const set = new Set(
      tt.calendar.filter((c) =>
        c[dow] === "1" && c.start_date <= ymd && c.end_date >= ymd
      ).map((c) => c.service_id),
    );
    for (const d of tt.dates) {
      if (d.date === ymd) {
        d.exception_type === "1"
          ? set.add(d.service_id)
          : set.delete(d.service_id);
      }
    }
    tt.active.set(ymd, set);
  }
  return tt.active.get(ymd)!;
}

/**
 * Jours de service de la veille de `t` (horaires après minuit : "25:10:00") au jour de `until`, leurs services et l'origine
 * de leurs heures : midi moins 12 h (et non minuit, décalé d'une heure les jours de changement d'heure).
 */
export function serviceDays(tt: Timetable, t: number, until = t) {
  const [from, to] = [t, until].map((x) =>
    Temporal.Instant.fromEpochMilliseconds(x).toZonedDateTimeISO("Europe/Paris")
      .toPlainDate()
  );
  return Array.from(
    { length: from.until(to).days + 2 },
    (_, i) => from.add({ days: i - 1 }),
  ).map((day) => ({
    midnight:
      day.toZonedDateTime({ timeZone: "Europe/Paris", plainTime: "12:00" })
        .epochMilliseconds - 12 * 3600_000,
    services: activeServices(tt, day),
  }));
}

const DEPARTURE_DAYS = 7;
/**
 * Départs prévus aux arrêts de `codes`, d'aujourd'hui 0 h (fin du service de la veille comprise) au 7e jour, ou au dernier jour
 * que l'horaire connaît : au-delà, l'absence de bus ne voudrait rien dire. Sans l'arrivée au terminus, où l'on ne monte pas.
 * `pickup_type` n'est pas lu : Optymo ne marque aucun arrêt où l'on ne peut que descendre.
 */
export function departures(
  tt: Timetable,
  codes: string[],
  now: number,
): Departures {
  const until = Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO("Europe/Paris").add({ days: DEPARTURE_DAYS - 1 });
  // Dernier jour publié de chaque réseau, urbain (services "U…") ou non : le premier fini arrête tout.
  const ends: Record<string, string> = {};
  for (
    const [id, day] of [
      ...tt.calendar.map((c) => [c.service_id, c.end_date]),
      ...tt.dates.filter((d) => d.exception_type === "1")
        .map((d) => [d.service_id, d.date]),
    ]
  ) {
    const urban = String(id.startsWith("U"));
    if (day > (ends[urban] ?? "")) ends[urban] = day;
  }
  const known = Object.values(ends).sort()[0] ?? "";
  const days = serviceDays(tt, now, until.epochMilliseconds);
  const wanted = new Set(codes);
  // Le nom d'abord : le quai Liberté Follereau (ligne 8) est à 33 m de Liberté Madrid et à 34 m de Liberté Follereau.
  const codeOf = tt.stops.map((s) => s.near ?? s.code);
  const found = new Map<string, Map<string, StopDepartures[number]>>();
  for (const trip of new Set([...tt.trips.values(), ...tt.blocks].flat())) {
    const { ligne, course: destination, seq } = trip;
    for (let i = 0; i + 3 < seq.length; i += 3) {
      const code = codeOf[seq[i]];
      // Deux quais du même arrêt à la suite : un seul départ, le dernier.
      if (
        !code || !wanted.has(code) || codeOf[seq[i + 3]] === code
      ) continue;
      const rows = found.get(code) ?? found.set(code, new Map()).get(code)!;
      for (const { midnight, services } of days) {
        const at = midnight + seq[i + 2] * 1000;
        if (!services.has(trip.service) || at < days[1].midnight) continue;
        const key = `${ligne}|${destination}`;
        (rows.get(key) ??
          rows.set(key, { ligne, destination, at: [] }).get(key)!)
          .at.push(Math.floor(at / 60_000));
      }
    }
  }
  return {
    last: [
      until.toPlainDate().toString(),
      known.replace(/^(\d{4})(\d\d)/, "$1-$2-"),
    ].sort()[0],
    stops: Object.fromEntries([...wanted].map((code) => {
      const rows = found.get(code);
      return [
        code,
        rows
          ? [...rows.values()].map((r) => ({
            ...r,
            // Deux bus de même destination dans la même minute : une seule ligne.
            at: [...new Set(r.at)].sort((a, b) => a - b)
              .map((m, i, all) => m - (all[i - 1] ?? 0)),
          }))
          : null,
      ];
    })),
  };
}

/**
 * Course théorique d'un bus à `along` m sur `shape` à `t` : celle du jour dont l'horaire à cette position est le plus proche
 * (au plus 15 min d'écart).
 */
export function findTrip(
  tt: Timetable | null,
  shape: Shape,
  along: number,
  t: number,
): Trip | null {
  const trips = tt?.trips.get(shape.shape_id);
  if (!trips) return null;
  const stops = shape.stops;
  let i = -1;
  while (i + 1 < stops.length && stops[i + 1].along <= along) i++;
  let best: Trip | null = null, bestGap = TRIP_MATCH_MS;
  for (const { midnight, services } of serviceDays(tt!, t)) {
    for (const trip of trips) {
      if (!services.has(trip.service)) continue;
      // Horaire à la position du bus : interpolé entre les arrêts horaires qui l'encadrent (certains de nos arrêts n'en
      // ont pas), départ du terminus avant le premier.
      let ia = i, ib = i + 1;
      while (ia >= 0 && !trip.times.has(stops[ia].code)) ia--;
      while (ib < stops.length && !trip.times.has(stops[ib].code)) ib++;
      const a = ia >= 0 ? trip.times.get(stops[ia].code) : undefined,
        b = trip.times.get(stops[ib]?.code);
      const sched = a && b
        ? a.dep +
          (b.arr - a.dep) * (along - stops[ia].along) /
            (stops[ib].along - stops[ia].along || 1)
        : b?.first
        ? b.dep
        : a && ib === stops.length
        ? a.arr
        : null;
      if (sched === null) continue;
      const gap = Math.abs(t - (midnight + sched * 1000));
      if (gap < bestGap) {
        bestGap = gap;
        best = dated(trip, midnight);
      }
    }
  }
  return best;
}

/**
 * Course en cours (ou attendue au terminus) d'un bus qui affiche `course` à `t`, d'après ses passages récents : on retrouve
 * son service voiture, celui dont les horaires collent le mieux à ces passages, puis sa course vers cette destination la
 * plus proche de `t`. Plus sûr que `findTrip` pour savoir ce que le bus fera ensuite : un bus en retard n'y est pas pris
 * pour le suivant, ni une variante pour une autre sur leur tronc commun.
 * Si aucun service ne colle (bus très en retard, ou qui a pris le service d'un autre), seuls comptent les passages de sa
 * dernière course, avec plus de tolérance au retard et presque aucune à l'avance.
 */
export function blockTrip(
  tt: Timetable | null,
  passes: { course: string; stop_code: string; t: number }[],
  course: string,
  t: number,
): Trip | null {
  // Suburbain ("Aéroparc/République") : le GTFS nomme et trace ces courses autrement, une sur quatre était fausse.
  if (!tt || course?.includes("/")) return null;
  const last = passes.at(-1)?.course;
  const own = passes.slice(passes.findLastIndex((p) => p.course !== last) + 1);
  return matchBlock(tt, passes, course, t, BLOCK_MATCH_MS) ??
    matchBlock(tt, own, course, t, LATE_MATCH_MS, EARLY_MS);
}

/**
 * Course d'un bus situé sur `shape` : celle de son service voiture (`run`, `blockTrip`) si elle passe par ce tracé, sinon la plus
 * proche de sa position. Un bus arrivé 20 min avant son départ a la course précédente pour plus proche : on le voyait
 * repartir aussitôt (surtout ligne 5 ; 19 à 40 % des erreurs de plus de 5 min au-delà de 10 min).
 */
export const tripOn = (
  tt: Timetable | null,
  run: Trip | null,
  shape: Shape,
  along: number,
  t: number,
) =>
  run && tt?.trips.get(shape.shape_id)?.includes(run.gtfs)
    ? run
    : findTrip(tt, shape, along, t);

function matchBlock(
  tt: Timetable,
  passes: { course: string; stop_code: string; t: number }[],
  course: string,
  t: number,
  max: number, // écart moyen maximal
  early = Infinity, // avance maximale d'un passage
): Trip | null {
  let best: Trip | null = null, bestSum = max * passes.length;
  for (const { midnight, services } of serviceDays(tt, t)) {
    const away = (x: GtfsTrip) =>
      Math.max(midnight + x.dep * 1000 - t, t - midnight - x.end * 1000, 0);
    for (const block of tt.blocks) {
      if (!services.has(block[0].service)) continue;
      let sum = 0;
      for (const p of passes) {
        let gap = Math.max(TRIP_MATCH_MS, 1.5 * max); // passage que ce service ne prévoit pas
        for (const x of block) {
          const s = x.course === p.course && x.times.get(p.stop_code);
          if (!s) continue;
          const late = p.t - midnight - s.arr * 1000;
          if (late >= -early) gap = Math.min(gap, Math.abs(late));
        }
        if ((sum += gap) >= bestSum) break;
      }
      if (sum >= bestSum) continue;
      const trips = block.filter((x) => x.shape_id && x.course === course);
      if (!trips.length) continue;
      bestSum = sum;
      best = dated(
        trips.reduce((a, b) => away(b) < away(a) ? b : a),
        midnight,
      );
    }
  }
  return best;
}
