import { alongAt } from "../shared/busTrack.ts";
import type { Coords } from "../shared/types.ts";
import { alongAfter, MAX_GAP_MS, type Shape } from "./collector.ts";
import type { Db } from "./db.ts";
import { type Model, timeline } from "./predictor.ts";
import type { Trip } from "./timetable.ts";

// Signalements d'usagers à un arrêt : « il est là » ou « il n'est pas là ». Chacun corrige la place du bus jusqu'au relevé GPS
// suivant, à hauteur de la confiance en son auteur, puis ce relevé le confirme ou le dément.

export type Report = {
  at: string;
  stop_code: string;
  pupitre: string;
  ligne: string;
  course: string;
  shape_id: string;
  present: number;
  weight: number;
};

const ANONYMOUS_WEIGHT = 0.3;
const LEARN_WEIGHT = 0.5; // en deçà, un signalement confirmé n'entre pas dans l'apprentissage
const REPEAT_MS = 10 * 60_000;
export const NEAR_M = 100; // on voit venir le bus avant qu'il soit à l'arrêt, et le GPS date à 15 s près
const MAX_CHECK_GAP_MS = 10 * 60_000;

const isoAt = (t: number) => new Date(t).toISOString();

/** Confiance (0 à 1) : 1 pour un signaleur de confiance, sinon selon ses signalements déjà vérifiés par le GPS. */
export function weightOf(db: Db, userId: number | null): number {
  if (userId === null) return ANONYMOUS_WEIGHT;
  const { trusted, ok, n } = db.prepare(`
    SELECT (SELECT trusted FROM users WHERE id = ?) AS trusted,
      COALESCE(SUM(verdict), 0) AS ok, COUNT(verdict) AS n
    FROM reports WHERE user_id = ?`).get(userId, userId) as {
    trusted: number | null;
    ok: number;
    n: number;
  };
  return trusted ? 1 : (ok + 1) / (n + 3);
}

/** Le passage signalé rejoint ceux du GPS, dont Optymouais et le ML apprennent ; `arrivals_once` écarte le second des deux. */
const addArrival = (db: Db, r: Omit<Report, "present" | "weight">) =>
  db.prepare(
    "INSERT OR IGNORE INTO arrivals (pupitre, ligne, course, shape_id, stop_code, arrived_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(r.pupitre, r.ligne, r.course, r.shape_id, r.stop_code, r.at);

/**
 * Enregistre un signalement ; la même réponse du même compte pour ce bus dans les 10 min ne compte qu'une fois. Rend son `id` et
 * son poids, null s'il est ignoré. `learn` faux : pas un passage, même d'un signaleur de confiance.
 */
export function addReport(
  db: Db,
  r: Omit<Report, "at" | "present" | "weight"> & { present: boolean },
  userId: number | null,
  now: number,
  learn = true,
) {
  const present = Number(r.present), at = isoAt(now);
  if (
    userId !== null && db.prepare(
      "SELECT 1 FROM reports WHERE user_id = ? AND pupitre = ? AND stop_code = ? AND present = ? AND at > ?",
    ).get(userId, r.pupitre, r.stop_code, present, isoAt(now - REPEAT_MS))
  ) return null;
  const weight = weightOf(db, userId);
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO reports (at, stop_code, pupitre, ligne, course, shape_id, present, user_id, weight)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    at,
    r.stop_code,
    r.pupitre,
    r.ligne,
    r.course,
    r.shape_id,
    present,
    userId,
    weight,
  );
  if (r.present && weight === 1 && learn) addArrival(db, { ...r, at });
  return { id: Number(lastInsertRowid), weight };
}

/** Signalements depuis `since`, le plus fiable puis le plus récent en dernier. */
export const recentReports = (db: Db, since: string) =>
  db.prepare("SELECT * FROM reports WHERE at > ? ORDER BY weight, at")
    .all(since) as Report[];

/**
 * Un usager qui suit ce bus peut-il le dire à l'arrêt `code` ? `gps` : sa place (m) au dernier relevé, `here` : sa place estimée
 * maintenant. Le site propose l'arrêt attendu, celui d'avant et celui d'après. Un rang de plus ici : le bus qu'il dessine a un
 * peu de retard sur `here`. Jamais un arrêt que le GPS a déjà vu passer : un bus ne recule pas.
 */
export function isPlausible(
  { stops }: Pick<Shape, "stops">,
  code: string,
  gps: number,
  here: number,
) {
  const ahead = stops.findIndex((s) => s.along >= here);
  const next = ahead < 0 ? stops.length : ahead;
  return stops.some((s, i) =>
    s.code === code && Math.abs(i - next) <= 2 && s.along >= gps - NEAR_M
  );
}

/**
 * Place (m le long du tracé) d'un bus vu par GPS à `t`, à l'heure du signalement `r`, plus récent : sa place estimée, tirée
 * selon la confiance vers l'arrêt s'il y est, ou vers son dernier relevé GPS s'il n'y est pas (au pire, il n'a pas bougé).
 * null si l'arrêt n'est pas devant lui (à `NEAR_M` près s'il y est : le GPS peut l'avoir mis juste après).
 */
export function alongWith(
  model: Model,
  { shape, along, trip }: { shape: Shape; along: number; trip: Trip | null },
  t: number,
  still: boolean,
  r: Pick<Report, "at" | "stop_code" | "present" | "weight">,
) {
  const stop = shape.stops.find((s) =>
    s.code === r.stop_code && s.along >= along - (r.present ? NEAR_M : 0)
  );
  if (!stop) return null;
  const guess = still
    ? along
    : alongAt(timeline(model, shape, along, t, trip), Date.parse(r.at));
  return guess + r.weight * ((r.present ? stop.along : along) - guess);
}

type Fix = Coords & { t: number };
/**
 * Ce que disent d'un signalement fait à `t` les relevés GPS d'avant (`prev`) et d'après (`next`) : `ok` null s'ils ne permettent pas
 * de juger. `between` : le bus a franchi l'arrêt entre les deux.
 */
export function verdictOf(
  shape: Shape,
  r: Pick<Report, "stop_code" | "present">,
  t: number,
  prev: Fix,
  next: Fix,
): { ok: boolean | null; between: boolean } {
  const unknown = { ok: null, between: false };
  const gap = next.t - prev.t;
  const stop = shape.stops.find((s) => s.code === r.stop_code)?.along;
  const a = alongAfter(shape, prev);
  const b = a === null ? null : alongAfter(shape, next, a);
  if (
    stop === undefined || a === null || b === null || b < a - NEAR_M ||
    gap > MAX_CHECK_GAP_MS
  ) return unknown;
  if (r.present) {
    return {
      ok: stop >= a - NEAR_M && stop <= b + NEAR_M,
      between: stop > a && stop <= b,
    };
  }
  if (gap > MAX_GAP_MS) return unknown;
  const at = a + (b - a) * (t - prev.t) / gap;
  return { ok: Math.abs(at - stop) > NEAR_M, between: false };
}

/**
 * Juge les signalements des 15 dernières minutes dont le bus a donné une nouvelle position. Un « il est là » confirmé et assez
 * fiable comble un trou du GPS (plus de 3 min, où nous n'interpolons aucun passage).
 */
export function checkReports(db: Db, shapes: Map<string, Shape>, now: number) {
  const position = (when: string) =>
    db.prepare(
      `SELECT course, horodate, lat, lng FROM positions WHERE pupitre = ? AND horodate ${when} LIMIT 1`,
    );
  const before = position("<= ? ORDER BY horodate DESC");
  const after = position("> ? ORDER BY horodate");
  const setVerdict = db.prepare("UPDATE reports SET verdict = ? WHERE id = ?");
  const rows = db.prepare(
    "SELECT * FROM reports WHERE verdict IS NULL AND at > ?",
  ).all(isoAt(now - 15 * 60_000)) as (Report & { id: number })[];
  for (const r of rows) {
    const shape = shapes.get(r.shape_id);
    const [prev, next] = [before, after].map((q) => {
      const p = q.get(r.pupitre, r.at) as
        | Coords & { course: string; horodate: string }
        | undefined;
      return p?.course === r.course
        ? { lat: p.lat, lng: p.lng, t: Date.parse(p.horodate) }
        : null;
    });
    if (!shape || !prev || !next) continue;
    const { ok, between } = verdictOf(shape, r, Date.parse(r.at), prev, next);
    if (ok === null) continue;
    setVerdict.run(Number(ok), r.id);
    if (
      between && r.weight >= LEARN_WEIGHT && next.t - prev.t > MAX_GAP_MS
    ) addArrival(db, r);
  }
}
