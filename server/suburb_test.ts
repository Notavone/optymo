import { assertEquals } from "@std/assert";
import {
  detectArrivals,
  makeShape,
  shapesFromDb,
  UPSERT_LINE,
} from "./collector.ts";
import { openDb } from "./db.ts";
import { segmentsOf } from "./predictor.ts";
import { alongPath, readSuburb, saveSuburb } from "./suburb.ts";
import { parseGtfs, stopAccess } from "./timetable.ts";
import { zipOf } from "./zip_test_util.ts";

const at = (lat: number, lng = 6.85) => ({ lat, lng });

Deno.test("alongPath : dans l'ordre de passage, même si le tracé reprend la même rue", () => {
  const allerRetour = [47.63, 47.64, 47.63].map((lat) => at(lat));
  const m = alongPath(allerRetour, [47.632, 47.64, 47.632].map((x) => at(x)))!;
  assertEquals(m.map(Math.round), [222, 1112, 2002]);
  assertEquals(alongPath([at(47.63), at(47.64)], [at(47.64), at(47.63)]), null); // à contresens
});

// Ligne 20 : Mairie (Chaux) -> Mairie (Lepuix) -> République, connue d'Optymo. Le tracé passe aussi devant Urbain, sans s'y arrêter.
const GTFS = zipOf({
  "routes.txt":
    "route_id,agency_id,direction0_name\n20,OPTYMO_SUB,Valdoie\n51,OPTYMO_SUB,\n1,OPTYMO_URB,Cité",
  "stops.txt":
    `stop_id,stop_name,city_name,stop_lat,stop_lon,location_type,parent_station,wheelchair_boarding
SM,Mairie,Chaux,47.6302,6.85,1,,0
M1,Mairie,Chaux,47.63,6.85,0,SM,1
SL,Mairie,Lepuix,47.64,6.85,1,,0
L1,Mairie,Lepuix,47.64,6.85,0,SL,1
R1,République,Belfort,47.6513,6.85,0,,1
E1,École,Chaux,47.62,6.85,0,,1`,
  "trips.txt":
    "route_id,service_id,trip_id,trip_headsign,block_id,shape_id\n20,S,t1,Belfort,V,SN9\n51,S,e1,École,W,SN8",
  "stop_times.txt": `trip_id,arrival_time,departure_time,stop_id,stop_sequence
t1,08:00:00,08:00:00,M1,1
t1,08:05:00,08:05:00,L1,2
t1,08:10:00,08:10:00,R1,3
e1,08:00:00,08:00:00,E1,1
e1,08:05:00,08:05:00,L1,2`,
  "calendar_dates.txt": "service_id,date,exception_type\nS,20261221,1",
});

function base() {
  const db = openDb(":memory:");
  const stop = db.prepare("INSERT INTO stops VALUES (?, ?, ?, ?)");
  stop.run("urbain", "Urbain", 47.635, 6.85);
  stop.run("republique", "République", 47.65, 6.85); // à 145 m du quai : même nom
  const path = JSON.stringify([at(47.63), at(47.6513)]);
  db.prepare(UPSERT_LINE).run(
    "SN9",
    "20",
    "",
    path,
    "2026-12-21T03:00:00.000Z",
  );
  return db;
}
const ours = (db: ReturnType<typeof openDb>) =>
  db.prepare("SELECT code, nom, lat, lng FROM stops ORDER BY code").all() as {
    code: string;
    nom: string;
    lat: number;
    lng: number;
  }[];
const read = async (db: ReturnType<typeof openDb>) =>
  saveSuburb(db, await readSuburb(GTFS, shapesFromDb(db), ours(db)));

Deno.test("arrêts suburbains : ceux de la course, nommés avec leur commune, sans l'arrêt urbain que le bus ne dessert pas", async () => {
  const db = base();
  assertEquals(shapesFromDb(db).get("SN9")!.stops.map((s) => s.code), [
    "urbain",
    "republique",
  ]); // avant : seulement les arrêts d'Optymo à moins de 40 m
  await read(db);
  // Pas d'arrêt scolaire (École) ; la position est celle de la station, commune aux deux quais.
  assertEquals(ours(db).map((s) => [s.code, s.nom, s.lat]), [
    ["republique", "République", 47.65],
    ["sub-mairie-chaux", "Mairie (Chaux)", 47.6302],
    ["sub-mairie-lepuix", "Mairie (Lepuix)", 47.64],
    ["urbain", "Urbain", 47.635],
  ]);
  const shape = shapesFromDb(db).get("SN9")!;
  assertEquals(shape.stops.map((s) => [s.code, Math.round(s.along)]), [
    ["sub-mairie-chaux", 0],
    ["sub-mairie-lepuix", 1112],
    ["republique", 2368],
  ]);
  assertEquals([shape.ends, shape.complete], [["Mairie", "République"], true]);
  await read(db); // relu chaque nuit, avec nos propres arrêts suburbains en base
  assertEquals(ours(db).length, 4);
  assertEquals(shapesFromDb(db).get("SN9")!.stops.length, 3);
  // Tracé modifié par Optymo : les distances ne valent plus rien jusqu'à la prochaine lecture de l'horaire.
  const path = JSON.stringify([at(47.62), at(47.6513)]);
  db.prepare(UPSERT_LINE).run(
    "SN9",
    "20",
    "",
    path,
    "2026-12-22T03:00:00.000Z",
  );
  assertEquals(shapesFromDb(db).get("SN9")!.complete, undefined);
});

Deno.test("parseGtfs : horaires et accès de tous les arrêts suburbains, destination comme le flux des bus", async () => {
  const db = base();
  await read(db);
  const tt = await parseGtfs(GTFS, shapesFromDb(db), ours(db));
  const [trip] = tt.trips.get("SN9")!;
  assertEquals([...trip.times.keys()], [
    "sub-mairie-chaux",
    "sub-mairie-lepuix",
    "republique",
  ]);
  assertEquals(trip.course, "Mairie/République");
  assertEquals(stopAccess(tt).get("sub-mairie-lepuix"), true);
});

Deno.test("saveSuburb : passages retrouvés une seule fois dans les positions déjà relevées", async () => {
  const db = base();
  const now = Date.now();
  const pos = db.prepare(
    "INSERT INTO positions VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  [47.638, 47.642].forEach((lat, i) => {
    const t = new Date(now - 3600_000 + i * 60_000).toISOString();
    pos.run("7", "20", "Mairie/République", t, lat, 6.85, null, t);
  });
  await read(db);
  await read(db);
  const rows = db.prepare("SELECT stop_code, arrived_at FROM arrivals")
    .all() as {
      stop_code: string;
      arrived_at: string;
    }[];
  assertEquals(rows.map((r) => r.stop_code), ["sub-mairie-lepuix"]);
  assertEquals(
    Math.round((Date.parse(rows[0].arrived_at) - now + 3600_000) / 1000),
    30, // à mi-chemin des deux positions
  );
});

Deno.test("suburbain : « départ/destination » fait préférer la bonne variante, sans en écarter une seule", async () => {
  const db = base();
  await read(db);
  const right = shapesFromDb(db).get("SN9")!;
  const wrong = {
    ...right,
    shape_id: "SN7",
    ends: ["Mairie", "Ailleurs"] as [string, string],
  };
  const pass = (shapes: typeof right[], course: string) =>
    detectArrivals(shapes, { ...at(47.638), t: 0 }, {
      ...at(47.642),
      t: 60_000,
    }, course)
      .map((a) => a.shape_id);
  assertEquals(pass([wrong, right], "Mairie/République"), ["SN9"]);
  assertEquals(pass([wrong], "Mairie/République"), ["SN7"]);
});

Deno.test("tracé en boucle : l'arrêt du retour n'est compté qu'une fois, mais reste le terminus", () => {
  const stops = ["a", "b", "c"].map((code) => ({
    code,
    nom: code,
    ...at(47.6),
  }));
  const served = ["a", "b", "c", "a"].map((code, i) => ({
    code,
    along: i * 100,
  }));
  const shape = makeShape("SN1", "9", [], stops, served);
  assertEquals(shape.stops.map((s) => s.code), ["a", "b", "c"]);
  assertEquals(shape.ends, ["a", "a"]);
});

Deno.test("segmentsOf : un ancien passage à un arrêt que la course ne dessert pas ne coupe pas le segment", async () => {
  const db = base();
  await read(db);
  const row = (stop_code: string, t: number) => ({
    pupitre: "7",
    course: "Mairie/République",
    shape_id: "SN9",
    stop_code,
    arrived_at: "",
    t,
  });
  const segs = segmentsOf(
    [
      row("sub-mairie-chaux", 0),
      row("urbain", 60_000),
      row("sub-mairie-lepuix", 120_000),
    ],
    shapesFromDb(db),
  );
  assertEquals(segs.map((s) => [s.i, s.dt]), [[0, 120_000]]);
});

Deno.test("saveSuburb : un arrêt disparu du GTFS reste tant qu'un tracé récent le dessert", async () => {
  const db = base();
  const now = new Date().toISOString();
  db.prepare("UPDATE lines SET updated_at = ?").run(now);
  await read(db);
  const other = { code: "sub-autre-chaux", nom: "Autre", ...at(47.6) };
  saveSuburb(db, { stops: [other], served: new Map() });
  assertEquals(ours(db).length, 5);
  db.prepare("UPDATE lines SET updated_at = '2026-01-01T00:00:00.000Z'").run();
  saveSuburb(db, { stops: [other], served: new Map() });
  assertEquals(ours(db).map((s) => s.code), [
    "republique",
    "sub-autre-chaux",
    "urbain",
  ]);
});
