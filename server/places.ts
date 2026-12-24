import type { User } from "./accounts.ts";
import { inZone, PLACE_KINDS, type SavedPlaces } from "../shared/trips.ts";
import type { Db } from "./db.ts";

// Maison et Travail d'un compte. Données privées : rendues à leur seul propriétaire, jamais dans une adresse ni un journal.

const isKind = (kind: unknown) =>
  (PLACE_KINDS as readonly unknown[]).includes(kind);

/**
 * La page (`username` dans le corps) croit-elle écrire dans ce compte ? Non si un autre onglet en a changé depuis : le cookie est
 * commun, et le lieu de l'un irait dans le compte de l'autre.
 */
export const isFor = (user: User, body: unknown) =>
  (body as { username?: unknown } | null | undefined)?.username ===
    user.username;

export function listPlaces(db: Db, userId: number): SavedPlaces {
  const places: SavedPlaces = { maison: null, travail: null };
  const rows = db.prepare(
    "SELECT kind, name AS nom, lat, lng FROM places WHERE user_id = ?",
  ).all(userId) as {
    kind: keyof SavedPlaces;
    nom: string;
    lat: number;
    lng: number;
  }[];
  for (const { kind, nom, lat, lng } of rows) places[kind] = { nom, lat, lng };
  return places;
}

/** Enregistre `{ kind, nom, lat, lng }` (non vérifié) à la place du précédent ; faux si le lieu est refusé. */
export function setPlace(db: Db, userId: number, body: unknown): boolean {
  const { kind, nom, lat, lng } = (body ?? {}) as Record<string, unknown>;
  if (
    !isKind(kind) || typeof nom !== "string" || !nom.trim() ||
    nom.length > 200 || typeof lat !== "number" || typeof lng !== "number" ||
    !inZone({ lat, lng })
  ) return false;
  db.prepare(`
    INSERT INTO places (user_id, kind, name, lat, lng) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (user_id, kind) DO UPDATE SET name = excluded.name, lat = excluded.lat, lng = excluded.lng`)
    .run(userId, kind as string, nom.trim(), lat, lng);
  return true;
}

export function removePlace(db: Db, userId: number, kind: string) {
  db.prepare("DELETE FROM places WHERE user_id = ? AND kind = ?")
    .run(userId, kind);
}
