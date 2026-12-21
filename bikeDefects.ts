import type { Db } from "./db.ts";

export type BikeDefect = {
  id: number; label: string; created_at: string;
  present: number; fixed: number; last_vote_at: string; isFixed: boolean;
};

const now = () => new Date().toISOString();

/** Défauts d'un vélo avec leurs votes ; corrigé quand les « corrigé » dépassent les « présent » (signalement compris). */
export function listDefects(db: Db, bike: string): BikeDefect[] {
  const rows = db.prepare(`
    SELECT d.id, d.label, d.created_at,
      SUM(v.present = 1) AS present, SUM(v.present = 0) AS fixed, MAX(v.at) AS last_vote_at
    FROM bike_defects d JOIN bike_defect_votes v ON v.defect_id = d.id
    WHERE d.bike = ? GROUP BY d.id`).all(bike) as Omit<BikeDefect, "isFixed">[];
  return rows.map((r) => ({ ...r, isFixed: r.fixed > r.present }))
    .sort((a, b) => Number(a.isFixed) - Number(b.isFixed) || b.last_vote_at.localeCompare(a.last_vote_at));
}

/** Un défaut déjà ouvert avec ce libellé reçoit un vote « présent » ; sinon on en crée un nouveau. */
export function reportDefect(db: Db, bike: string, label: string): number {
  const open = listDefects(db, bike).find((d) => !d.isFixed && d.label === label);
  const id = open?.id ??
    Number(db.prepare("INSERT INTO bike_defects (bike, label, created_at) VALUES (?, ?, ?)")
      .run(bike, label, now()).lastInsertRowid);
  voteDefect(db, id, true);
  return id;
}

export function voteDefect(db: Db, id: number, present: boolean) {
  db.prepare("INSERT INTO bike_defect_votes (defect_id, present, at) VALUES (?, ?, ?)").run(id, present ? 1 : 0, now());
}
