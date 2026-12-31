import { GAP_MS } from "../shared/bikes.ts";
import { parisHour } from "./backtest.ts";
import type { Db } from "./db.ts";

// Ce que racontent les relevés d'une station, pour la page Données et sa fiche. Tout vient de nombres relevés toutes les 2 min :
// deux vélos échangés entre deux relevés ne se voient pas, les comptes sont donc des minimums.

const MIN = 60_000;
const TAKEN_MS = 5 * MIN; // au-delà, un relevé manque : on ne sait plus quand les vélos sont partis
const TRUCK = 4; // autant de vélos partis d'un coup : le camion d'Optymo
const BLIP_MS = 10 * MIN;
const BLIP_HOUR = "03"; // Optymo y publie de faux nombres pendant quelques minutes (132 des 167 allers-retours vus en décembre 2026)

export type BikeReading = { at: number; available: number };
export type EmptySpell = { day: string; nom: string; minutes: number };
export type Taken = { day: string; hour: string; nom: string; n: number };

/** Périodes sans aucun vélo, coupées aux trous de collecte ; celle en cours compte jusqu'au dernier relevé. */
export function emptySpells(readings: BikeReading[]) {
  const out: { from: number; to: number }[] = [];
  let last: BikeReading | undefined;
  for (const r of readings) {
    const follows = last?.available === 0 && r.at - last.at <= GAP_MS;
    if (follows) out.at(-1)!.to = r.at;
    else if (r.available === 0) out.push({ from: r.at, to: r.at });
    last = r;
  }
  return out;
}

/** Vélos pris entre deux relevés voisins, à l'heure du second. */
export function taken(readings: BikeReading[]) {
  const out: { at: number; n: number }[] = [];
  for (let i = 1; i < readings.length; i++) {
    const a = readings[i - 1], b = readings[i], n = a.available - b.available;
    if (n < 1 || n >= TRUCK || b.at - a.at > TAKEN_MS) continue;
    if (parisHour(b.at) === BLIP_HOUR) {
      // Le nombre d'après existait déjà juste avant, ou celui d'avant revient aussitôt.
      let j = i - 1, k = i;
      while (
        j >= 0 && b.at - readings[j].at <= BLIP_MS &&
        readings[j].available !== b.available
      ) j--;
      while (
        k < readings.length && readings[k].at - b.at <= BLIP_MS &&
        readings[k].available !== a.available
      ) k++;
      if (
        (j >= 0 && b.at - readings[j].at <= BLIP_MS) ||
        (k < readings.length && readings[k].at - b.at <= BLIP_MS)
      ) continue;
    }
    out.push({ at: b.at, n });
  }
  return out;
}

/** Relevés où le nombre change, avec le premier et le dernier ; null après chaque trou de collecte. */
export function changesOf(readings: BikeReading[]) {
  const out: { at: number; available: number | null }[] = [];
  readings.forEach((r, i) => {
    const prev = readings[i - 1], next = readings[i + 1];
    const gap = !next || next.at - r.at > GAP_MS;
    if (
      !prev || prev.available !== r.available ||
      out.at(-1)!.available === null || gap
    ) {
      out.push(r);
    }
    if (gap && next) out.push({ at: r.at + 1, available: null });
  });
  return out;
}

export const readingsOf = (db: Db, code: string, since: string) =>
  (db.prepare(
    "SELECT fetched_at AS at, available FROM bike_status WHERE station_code = ? AND fetched_at >= ? ORDER BY fetched_at",
  ).all(code, since) as { at: string; available: number }[])
    .map((r) => ({ at: Date.parse(r.at), available: r.available }));

/** Pour `counts` : une ligne par période vide, et les vélos pris par jour (UTC), heure de Paris et station. */
export function bikeUse(db: Db, since: string) {
  const spells: EmptySpell[] = [], uses: Taken[] = [];
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  for (
    const { code, nom } of db.prepare("SELECT code, nom FROM bike_stations")
      .all() as { code: string; nom: string }[]
  ) {
    const readings = readingsOf(db, code, since);
    for (const { from, to } of emptySpells(readings)) {
      spells.push({ day: day(from), nom, minutes: (to - from) / MIN });
    }
    const byHour = Map.groupBy(
      taken(readings),
      ({ at }) => `${day(at)}|${parisHour(at)}`,
    );
    for (const [key, list] of byHour) {
      const [d, hour] = key.split("|");
      uses.push({ day: d, hour, nom, n: list.reduce((s, x) => s + x.n, 0) });
    }
  }
  return { spells, uses };
}
