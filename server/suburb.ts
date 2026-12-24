import { detectArrivals, type Shape, shapesFromDb } from "./collector.ts";
import type { Db } from "./db.ts";
import { passesOnPath } from "../shared/geoUtils.ts";
import { type Coords, isSubStop } from "../shared/types.ts";
import {
  csv,
  gtfsStops,
  type OurStop,
  shapeLinker,
  subCode,
  unzip,
} from "./timetable.ts";

// Arrêts suburbains. La carte d'Optymo ne donne que les arrêts urbains ; les autres, et ceux que chaque tracé dessert vraiment,
// viennent de son horaire officiel (GTFS). Optymo n'a pas de page d'annonces pour eux : ils ne sont jamais demandés à son site.

const REPLAY_DAYS = 28; // comme l'entraînement (TRAIN_DAYS), seul lecteur de ces passages
const SAME_PASS_M = 1;

export type Suburb = {
  stops: (OurStop & { nom: string })[]; // sans ceux qu'Optymo donne déjà
  served: Map<string, { code: string; along: number }[]>; // notre shape_id -> tous ses arrêts, dans l'ordre
};

/** Distance (m) de chaque arrêt le long du tracé, dans l'ordre où le bus les dessert ; null si le tracé ne les suit pas. */
export function alongPath(path: Coords[], stops: Coords[]) {
  const out: number[] = [];
  for (const s of stops) {
    const ahead = passesOnPath(path, s).filter((x) =>
      x.along > (out.at(-1) ?? -1)
    );
    if (!ahead.length) return null;
    const best = Math.min(...ahead.map((x) => x.offset));
    // Rue parcourue deux fois : le premier passage, parmi les plus proches.
    out.push(ahead.find((x) => x.offset <= best + SAME_PASS_M)!.along);
  }
  return out;
}

/** Arrêts des lignes suburbaines régulières. Les services scolaires n'ont pas de sens nommé (`direction0_name`) : laissés de côté. */
export async function readSuburb(
  zip: Uint8Array,
  shapes: Map<string, Shape>,
  ourStops: OurStop[],
): Promise<Suburb> {
  const f = await unzip(zip);
  const text = (name: string) => f.get(name) ?? "";
  const regular = new Set(
    csv(text("routes.txt")).filter((r) =>
      r.agency_id === "OPTYMO_SUB" && r.direction0_name
    ).map((r) => r.route_id),
  );
  // Une course par tracé : toutes celles d'un tracé ont les mêmes arrêts.
  const traces = new Map(
    csv(text("trips.txt")).filter((t) => regular.has(t.route_id))
      .map((t) => [t.shape_id, t]),
  );
  const wanted = new Set([...traces.values()].map((t) => t.trip_id));
  const times = Map.groupBy(
    csv(text("stop_times.txt")).filter((x) => wanted.has(x.trip_id)),
    (x) => x.trip_id,
  );
  const rows = csv(text("stops.txt"));
  const { stops, rank } = gtfsStops(
    rows,
    ourStops.filter((s) => !isSubStop(s.code)),
  );
  const link = shapeLinker(text("shapes.txt"), shapes);
  const found = new Map<string, Suburb["stops"][number]>();
  const served: Suburb["served"] = new Map();
  for (const { trip_id, shape_id, route_id } of traces.values()) {
    const list = (times.get(trip_id) ?? [])
      .sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence))
      .flatMap((x) => rank.get(x.stop_id) ?? []).map((k) => {
        const quay = rows[k], ours = stops[k].code ?? stops[k].near;
        if (ours) return { ...stops[k], code: ours };
        const nom = quay.stop_name, commune = quay.city_name;
        const at = rows[rank.get(quay.parent_station) ?? k];
        const code = subCode(nom, commune);
        found.set(code, {
          code,
          // « Mairie » existe dans plusieurs communes, « Valdoie Blumberg » dit déjà la sienne.
          nom: nom.includes(commune) ? nom : `${nom} (${commune})`,
          lat: Number(at.stop_lat),
          lng: Number(at.stop_lon),
        });
        return { ...stops[k], code };
      });
    for (const shape of link(shape_id, route_id)) {
      if (shape.shape_id.startsWith("U") || !list.length) continue; // l'urbain garde les arrêts d'Optymo
      const along = alongPath(shape.path, list);
      if (!along) {
        console.error(
          `arrêts suburbains : ${shape.shape_id} ne suit pas sa course`,
        );
        continue;
      }
      served.set(
        shape.shape_id,
        list.map(({ code }, i) => ({ code, along: along[i] })),
      );
    }
  }
  return { stops: [...found.values()], served };
}

/** Enregistre ces arrêts et ceux de chaque tracé, puis, la première fois, retrouve les passages dans les positions déjà relevées. */
export function saveSuburb(db: Db, { stops, served }: Suburb) {
  if (!stops.length) return; // GTFS sans suburbain : garder ce que nous savons
  const stop = db.prepare(
    "INSERT OR REPLACE INTO stops (code, nom, lat, lng) VALUES (?, ?, ?, ?)",
  );
  const line = db.prepare("UPDATE lines SET stops = ? WHERE shape_id = ?");
  transaction(db, () => {
    for (const s of stops) stop.run(s.code, s.nom, s.lat, s.lng);
    for (const [id, list] of served) line.run(JSON.stringify(list), id);
    // Un arrêt disparu du GTFS reste tant qu'un tracé affiché (7 jours, `currentLines`) le dessert.
    db.prepare(
      `DELETE FROM stops WHERE code LIKE 'sub-%' AND code NOT IN (
         SELECT value FROM json_each(?) UNION
         SELECT s.value ->> 'code' FROM lines, json_each(lines.stops) AS s WHERE lines.updated_at > ?)`,
    ).run(
      JSON.stringify(stops.map((s) => s.code)),
      new Date(Date.now() - 7 * 86_400_000).toISOString(),
    );
  });
  const seen = db.prepare(
    "SELECT 1 FROM arrivals WHERE stop_code >= 'sub-' AND stop_code < 'sub.' LIMIT 1",
  ).get();
  if (!seen) replayArrivals(db);
}

function replayArrivals(db: Db) {
  const byLine = Map.groupBy(
    [...shapesFromDb(db).values()].filter((s) => s.complete),
    (s) => s.ligne,
  );
  // Un même dessin sous deux numéros donnerait deux tracés possibles : le premier suffit.
  for (const [ligne, list] of byLine) {
    byLine.set(ligne, [
      ...new Map(list.toReversed().map((s) => [JSON.stringify(s.path), s]))
        .values(),
    ]);
  }
  type Row = {
    pupitre: string;
    ligne: string;
    course: string;
    horodate: string;
    lat: number;
    lng: number;
  };
  const since = new Date(Date.now() - REPLAY_DAYS * 86_400_000).toISOString();
  const rows = db.prepare(
    `SELECT pupitre, ligne, course, horodate, lat, lng FROM positions
     WHERE ligne IN (SELECT value FROM json_each(?)) AND horodate > ? ORDER BY pupitre, horodate`,
  ).all(JSON.stringify([...byLine.keys()]), since) as Row[];
  const passes = rows.flatMap((b, i) => {
    const a = rows[i - 1];
    if (
      a?.pupitre !== b.pupitre || a.ligne !== b.ligne || a.course !== b.course
    ) return [];
    const at = (x: Row) => ({ ...x, t: Date.parse(x.horodate) });
    return detectArrivals(byLine.get(b.ligne)!, at(a), at(b), b.course ?? "")
      .map((x) => ({ ...x, b }));
  });
  // Sauf ceux déjà vus en direct, même sur une autre variante. Un arrêt d'Optymo à plus de 40 m du tracé ne l'était jamais.
  const insert = db.prepare(
    `INSERT OR IGNORE INTO arrivals (pupitre, ligne, course, shape_id, stop_code, arrived_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE NOT EXISTS (
       SELECT 1 FROM arrivals WHERE pupitre = ?1 AND stop_code = ?5 AND course IS ?3
         AND arrived_at > strftime('%Y-%m-%dT%H:%M:%fZ', ?6, '-10 minutes')
         AND arrived_at < strftime('%Y-%m-%dT%H:%M:%fZ', ?6, '+10 minutes'))`,
  );
  let n = 0;
  // Tout calculé avant d'écrire : le collecteur attend la fin de cette transaction.
  transaction(db, () => {
    for (const { b, shape_id, stop_code, arrived_at } of passes) {
      n += Number(
        insert.run(
          b.pupitre,
          b.ligne,
          b.course,
          shape_id,
          stop_code,
          arrived_at,
        ).changes,
      );
    }
  });
  console.log(`arrêts suburbains : ${n} passages retrouvés`);
}

function transaction(db: Db, f: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try {
    f();
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
