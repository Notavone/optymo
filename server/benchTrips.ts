// Banc d'essai des itinéraires : nos trajets comparés à ceux relevés à la main sur Google Maps. Rien ne l'importe, sauf son test.
//
//   deno run --allow-read --allow-write=<dossier> --allow-env server/benchTrips.ts <dossier> tirer
//   deno run --allow-read --allow-write=<dossier> --allow-env server/benchTrips.ts <dossier> <relevés.json> [detail]
//
// <dossier>/data : copies figées de gtfs.zip, osm-roads.json, osm-paths.json, altitudes.bil, osm-pois.json, et une base réduite à ses tables
// lines, stops et bike_stations. Les relevés restent dans ce dossier : ne jamais les publier. Sans réseau, exprès : les copies ne
// changent pas entre deux mesures.
import { haversineDistance } from "../shared/geoUtils.ts";
import type { Trip, TripMode, TripPoint } from "../shared/trips.ts";
import { shapesFromDb } from "./collector.ts";
import { openDb } from "./db.ts";
import { seeded } from "./ml.ts";
import { parsePois } from "./pois.ts";
import { type OurStop, parseGtfs } from "./timetable.ts";

/** Une proposition : ses bus dans l'ordre (aucun : à pied), son départ et son arrivée, en minutes. */
export type Offer = { lines: string[]; start: number; end: number };
type Search = {
  from: [number, number];
  to: [number, number];
  at: string; // heure de Paris, « 2027-01-12T08:00 »
  arriveBy: boolean;
};
/** `walk`, `bike` : durées en minutes, null si Google n'en donne pas. `bus` : sa première proposition sans train. */
type Reading = Search & {
  walk: number | null;
  bike: number | null;
  bus: { lines: string[]; start: string; end: string } | null;
};

const FILES = [
  "gtfs.zip",
  "osm-roads.json",
  "osm-paths.json",
  "altitudes.bil",
  "optymo.db",
];
const BUS_GAP = 5; // min

/** Durée proche : à `part` ou 2 min près. */
export const closeTo = (ours: number, google: number, part: number) =>
  Math.abs(ours - google) <= Math.max(2, part * google);

/**
 * « = » : mêmes lignes, départ et arrivée à 5 min près. « ~ » : bus ou marche comme Google, pas plus de bus, arrivée (« arriver
 * à » : départ) à 5 min près et 5 min de plus au maximum. « x » : autre chose.
 */
export function verdict(ours: Offer, google: Offer, arriveBy: boolean) {
  const near = (k: "start" | "end") => Math.abs(ours[k] - google[k]) <= BUS_GAP;
  if (
    ours.lines.join() === google.lines.join() && near("start") && near("end")
  ) {
    return "=";
  }
  return !ours.lines.length === !google.lines.length &&
      ours.lines.length <= google.lines.length &&
      near(arriveBy ? "start" : "end") &&
      ours.end - ours.start <= google.end - google.start + BUS_GAP
    ? "~"
    : "x";
}

/** Intervalle à 95 % (Wilson) d'un taux de `k` sur `n`. */
export function wilson(k: number, n: number) {
  const z = 1.96, p = k / n, d = 1 + z * z / n;
  const mid = (p + z * z / (2 * n)) / d;
  const half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [mid - half, mid + half];
}

const instant = (local: string) =>
  Temporal.PlainDateTime.from(local).toZonedDateTime("Europe/Paris")
    .epochMilliseconds;
/** « 08:39 » le plus proche de `t`, en minutes depuis `t`. */
function minutesFrom(t: number, clock: string) {
  const day = Temporal.Instant.fromEpochMilliseconds(t)
    .toZonedDateTimeISO("Europe/Paris").toPlainDate();
  const gap = (instant(`${day}T${clock}`) - t) / 60_000;
  return gap < -720 ? gap + 1440 : gap > 720 ? gap - 1440 : gap;
}

/** 80 trajets neufs au hasard dans Belfort : les 70 premiers à noter, les autres pour remplacer ceux sans réponse comparable. */
async function draw(): Promise<Search[]> {
  const db = openDb();
  const stops = db.prepare("SELECT lat, lng FROM stops").all() as TripPoint[];
  const pois = parsePois(await Deno.readTextFile("data/osm-pois.json"), stops);
  const places = [...stops, ...pois].filter(({ lat, lng }) =>
    lat > 47.61 && lat < 47.675 && lng > 6.80 && lng < 6.90
  );
  const WHEN: [string, boolean][] = [ // un mardi hors vacances, un samedi et un dimanche
    ["2027-01-12T06:15", false],
    ["2027-01-12T08:00", false],
    ["2027-01-12T10:30", false],
    ["2027-01-12T14:00", false],
    ["2027-01-12T17:30", false],
    ["2027-01-12T20:30", false],
    ["2027-01-16T15:00", false],
    ["2027-01-17T15:00", false],
    ["2027-01-12T09:00", true],
    ["2027-01-12T18:30", true],
  ];
  const KM = [[0.5, 1.5], [1.5, 3], [3, 7]]; // à vol d'oiseau
  const rand = seeded(20270112);
  const any = () => places[Math.floor(rand() * places.length)];
  const round = (p: TripPoint): [number, number] => [
    Number(p.lat.toFixed(5)),
    Number(p.lng.toFixed(5)),
  ];
  return Array.from({ length: 80 }, (_, i) => {
    const [min, max] = KM[i % 3], [at, arriveBy] = WHEN[i % WHEN.length];
    for (;;) {
      const a = any(), b = any();
      const km = haversineDistance(a.lat, a.lng, b.lat, b.lng) / 1000;
      if (km >= min && km < max) {
        return { from: round(a), to: round(b), at, arriveBy };
      }
    }
  });
}

/** Le vrai moteur, sur les copies figées et sans bus en direct. */
export async function engine() {
  for (const f of FILES) Deno.statSync(`data/${f}`);
  const db = openDb();
  const stops = db.prepare("SELECT code, nom, lat, lng FROM stops")
    .all() as OurStop[];
  const zip = await Deno.readFile("data/gtfs.zip");
  const worker = await import("./tripWorker.ts"); // ouvre data/optymo.db dès l'import : après le changement de dossier
  await worker.prepare(await parseGtfs(zip, shapesFromDb(db), stops));
  const bikes = { from: 0, step: 900_000, usualFrom: 0, stations: new Map() };
  return ({ from, to, at, arriveBy }: Search, modes: TripMode[]) => {
    const t = instant(at), point = ([lat, lng]: number[]) => ({ lat, lng });
    return worker.trips(
      {
        from: point(from),
        to: point(to),
        at: new Date(t).toISOString(),
        arriveBy,
        modes,
        maxTransfers: 2,
        wheelchair: false,
      },
      [],
      bikes,
      arriveBy ? t - 3 * 3600_000 : t,
    )!.trips;
  };
}

export function offerOf(trip: Trip, t: number): Offer {
  const min = (iso: string) => (Date.parse(iso) - t) / 60_000;
  return {
    lines: trip.legs.flatMap((l) => l.kind === "bus" ? l.ligne : []),
    start: min(trip.start),
    end: min(trip.end),
  };
}

async function score(file: string, detail: boolean) {
  const readings: Reading[] = JSON.parse(await Deno.readTextFile(file));
  const search = await engine();
  const tally = { bus: "", pied: "", velo: "" };
  let listed = 0, optymo = 0;
  readings.forEach((r, i) => {
    const t = instant(r.at);
    const minutes = (modes: TripMode[]) => {
      const [first] = search(r, modes);
      return first && offerOf(first, t);
    };
    const row: string[] = [];
    for (
      const [name, mode, google, part] of [
        ["pied", "pied", r.walk, 0.10],
        ["velo", "monvelo", r.bike, 0.15],
      ] as const
    ) {
      if (google === null) continue;
      const o = minutes([mode]), ours = o ? o.end - o.start : Infinity;
      const v = closeTo(ours, google, part) ? "=" : "x";
      tally[name] += v;
      row.push(`${name} ${ours.toFixed(1)}/${google} ${v}`);
    }
    if (r.bus) {
      const google = {
        lines: r.bus.lines,
        start: minutesFrom(t, r.bus.start),
        end: minutesFrom(t, r.bus.end),
      };
      const offers = search(r, ["bus", "pied"]).map((x) => offerOf(x, t));
      const all = offers.map((o) => verdict(o, google, r.arriveBy));
      tally.bus += all[0] ?? "x";
      if (all.some((v) => v !== "x")) listed++;
      const show = (o: Offer) =>
        `${o.lines.join(">") || "pied"} ${o.start.toFixed(0)}..${
          o.end.toFixed(0)
        }`;
      row.push(
        `bus ${offers[0] ? show(offers[0]) : "rien"} / ${show(google)} ${
          all[0] ?? "x"
        }${
          all[0] === "x" ? ` (rang ${all.findIndex((v) => v !== "x") + 1})` : ""
        }`,
      );
    }
    const [site] = search(r, ["bus", "velo", "pied"]);
    if (site?.legs.some((l) => l.kind === "bike")) optymo++;
    if (detail) console.log(`#${i + 1} ${r.at} ${row.join(" | ")}`);
  });
  const line = (name: string, marks: string) => {
    const n = marks.length, k = marks.replaceAll("x", "").length;
    const [a, b] = wilson(k, n).map((x) => (100 * x).toFixed(0));
    console.log(
      `${name} : ${k}/${n} (${(100 * k / n).toFixed(0)} %, IC 95 % ${a}-${b})`,
    );
  };
  line("bus ou marche, 1re proposition", tally.bus);
  line("à pied", tally.pied);
  line("à vélo", tally.velo);
  line("total", tally.bus + tally.pied + tally.velo);
  console.log(`dans notre liste : ${listed}/${tally.bus.length}`);
  console.log(`vélo Optymo en 1re place : ${optymo}/${readings.length}`);
  console.log(JSON.stringify(tally)); // pour comparer deux versions trajet par trajet
}

if (import.meta.main) {
  const [dir, what, detail] = Deno.args;
  Deno.chdir(dir);
  if (what === "tirer") console.log(JSON.stringify(await draw()));
  else await score(what, detail === "detail");
}
