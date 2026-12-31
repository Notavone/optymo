import type { StationProblem, StationProblemKind } from "../shared/bikes.ts";
import { readingsOf, taken } from "./bikeStats.ts";
import type { Db } from "./db.ts";

// Problèmes signalés par les usagers à une station de vélos. Affichés sur sa fiche, sans effet sur les trajets.

const KEPT_MS = 24 * 3600_000; // supposé : aucun signalement pour le mesurer encore

export const isProblem = (kind: unknown): kind is StationProblemKind =>
  kind === "take" || kind === "return";

/** `voter` : identifiant tiré par l'appareil, jamais rendu par l'API ; signaler de nouveau renouvelle son signalement. */
export function reportStation(
  db: Db,
  code: string,
  kind: StationProblemKind,
  voter: string,
  now: number,
) {
  db.prepare(`
    INSERT INTO station_reports (station_code, kind, voter, at) VALUES (?, ?, ?, ?)
    ON CONFLICT (station_code, kind, voter) DO UPDATE SET at = excluded.at`)
    .run(code, kind, voter, new Date(now).toISOString());
}

/** Problèmes signalés depuis 24 h. « Aucun vélo ne part » tombe dès qu'un vélo est pris après le signalement. */
export function stationProblems(
  db: Db,
  code: string,
  now: number,
): StationProblem[] {
  const rows = db.prepare(
    "SELECT kind, at FROM station_reports WHERE station_code = ? AND at > ? ORDER BY at, kind",
  ).all(code, new Date(now - KEPT_MS).toISOString()) as {
    kind: StationProblemKind;
    at: string;
  }[];
  const first = rows.find((r) => r.kind === "take");
  const lastTaken = first &&
    taken(readingsOf(db, code, first.at)).at(-1)?.at;
  // Un vélo parti entre le signalement et le premier relevé d'après ne se voit pas : l'alerte dure alors un peu trop.
  const open = rows.filter((r) =>
    r.kind !== "take" || !lastTaken || Date.parse(r.at) > lastTaken
  );
  return [...Map.groupBy(open, (r) => r.kind)].map(([kind, list]) => ({
    kind,
    n: list.length,
    last: list.at(-1)!.at,
  }));
}
