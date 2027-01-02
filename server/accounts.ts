import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { type Db, transaction } from "./db.ts";

export type Favorites = { stops: string[]; bikes: string[]; lines: string[] };
export type User = { id: number; username: string };

const USERNAME_RE = /^[\w.-]{3,30}$/;
export const SESSION_MS = 90 * 24 * 3600_000;

/** Pseudo et mot de passe acceptables à l'inscription. */
export const validCredentials = (username: unknown, password: unknown) =>
  typeof username === "string" && USERNAME_RE.test(username) &&
  typeof password === "string" && password.length >= 8 &&
  password.length <= 200;

// Asynchrone : la version synchrone bloquerait l'API et la collecte 0,2 s par connexion.
const hash = (password: string, salt: Uint8Array) =>
  new Promise<Uint8Array>((resolve, reject) =>
    scrypt(
      password,
      salt,
      32,
      { N: 2 ** 15, r: 8, p: 3, maxmem: 2 ** 26 },
      (e, key) => e ? reject(e) : resolve(key),
    )
  );

/** Crée le compte ; null si le pseudo est déjà pris (majuscules ignorées). */
export async function register(
  db: Db,
  username: string,
  password: string,
): Promise<User | null> {
  const salt = randomBytes(16);
  const key = await hash(password, salt);
  const { changes, lastInsertRowid } = db.prepare(
    "INSERT OR IGNORE INTO users (username, password, created_at) VALUES (?, ?, ?)",
  ).run(
    username,
    `${salt.toString("hex")}:${Buffer.from(key).toString("hex")}`,
    new Date().toISOString(),
  );
  return changes ? { id: Number(lastInsertRowid), username } : null;
}

/** null si le pseudo ou le mot de passe est faux. */
export async function login(
  db: Db,
  username: string,
  password: string,
): Promise<User | null> {
  const u = db.prepare(
    "SELECT id, username, password FROM users WHERE username = ?",
  ).get(username) as (User & { password: string }) | undefined;
  // Pseudo inconnu : même calcul, pour que la durée de la réponse ne le révèle pas.
  const [salt, key] = (u?.password ?? `${"0".repeat(32)}:${"0".repeat(64)}`)
    .split(":").map((s) => Buffer.from(s, "hex"));
  const ok = timingSafeEqual(await hash(password, salt), key);
  return u && ok ? { id: u.id, username: u.username } : null;
}

const tokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/**
 * Ouvre une session et rend son jeton ; seule son empreinte est en base. null si le compte a été supprimé pendant la
 * connexion : son `id` peut déjà être celui d'un autre.
 */
export function openSession(
  db: Db,
  user: User,
  now = Date.now(),
): string | null {
  const token = randomBytes(32).toString("hex");
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?")
    .run(new Date(now).toISOString());
  const { changes } = db.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at) SELECT ?, id, ? FROM users WHERE id = ? AND username = ?",
  ).run(
    tokenHash(token),
    new Date(now + SESSION_MS).toISOString(),
    user.id,
    user.username,
  );
  return changes ? token : null;
}

export function userOf(db: Db, token: string, now = Date.now()): User | null {
  return (db.prepare(`
    SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?`)
    .get(tokenHash(token), new Date(now).toISOString()) as User | undefined) ??
    null;
}

export function closeSession(db: Db, token: string) {
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash(token));
}

/**
 * Supprime le compte et tout ce qui lui appartient. Ses appareils restent abonnés, sans compte, pour leurs propres alertes. Ses
 * signalements restent, sans auteur : SQLite peut redonner son `id` à un autre compte. Ses paris aussi, dont dépend la cagnotte
 * des autres (game.ts). Une table de plus avec `user_id` va ici.
 */
export function deleteAccount(db: Db, userId: number) {
  transaction(db, () => {
    for (
      const sql of [
        "UPDATE push_devices SET user_id = NULL WHERE user_id = ?", // efface aussi les alertes de ses trajets réguliers
        "UPDATE reports SET user_id = NULL WHERE user_id = ?",
        "UPDATE bets SET user_id = NULL WHERE user_id = ?",
        "DELETE FROM duels WHERE user_id = ?",
        "DELETE FROM spent WHERE user_id = ?",
        "DELETE FROM worn WHERE user_id = ?",
        "DELETE FROM caught_lines WHERE user_id = ?",
        "DELETE FROM rides WHERE user_id = ?",
        "DELETE FROM ride_ids WHERE user_id = ?",
        "DELETE FROM notifications WHERE user_id = ?",
        "DELETE FROM repeats WHERE user_id = ?",
        "DELETE FROM places WHERE user_id = ?",
        "DELETE FROM favorites WHERE user_id = ?",
        "DELETE FROM sessions WHERE user_id = ?",
        "DELETE FROM users WHERE id = ?",
      ]
    ) db.prepare(sql).run(userId);
  });
}

/**
 * La page (`username` dans le corps) croit-elle écrire dans ce compte ? Non si un autre onglet en a changé depuis : le cookie est
 * commun, et le favori ou le lieu de l'un irait dans le compte de l'autre. `orMissing` : accepter une page qui ne le dit pas.
 */
export function isFor(user: User, body: unknown, orMissing = false) {
  const username = (body as { username?: unknown } | null | undefined)
    ?.username;
  return username === user.username || (orMissing && username === undefined);
}

/** Codes favoris du compte, dans l'ordre d'ajout. */
export function listFavorites(db: Db, userId: number): Favorites {
  const rows = db.prepare(
    "SELECT kind, code FROM favorites WHERE user_id = ? ORDER BY rowid",
  ).all(userId) as { kind: string; code: string }[];
  const of = (kind: string) =>
    rows.filter((r) => r.kind === kind).map((r) => r.code);
  return { stops: of("stops"), bikes: of("bikes"), lines: of("lines") };
}

const MAX_CODES = 500; // par requête : au-delà, des milliers de lectures de suite bloqueraient tout le serveur
/** Ajoute des favoris reçus du navigateur (`{ stops, bikes, lines }`, non vérifié) ; les codes inconnus sont ignorés. */
export function addFavorites(db: Db, userId: number, favorites: unknown) {
  const f = favorites as Partial<Record<string, unknown>> | null | undefined;
  for (
    const [kind, table, column] of [
      ["stops", "stops", "code"],
      ["bikes", "bike_stations", "code"],
      ["lines", "lines", "ligne"],
    ]
  ) {
    const codes = f?.[kind];
    if (!Array.isArray(codes)) continue;
    const add = db.prepare(
      `INSERT OR IGNORE INTO favorites (user_id, kind, code) SELECT ?, ?, ${column} FROM ${table} WHERE ${column} = ?`,
    );
    for (const c of codes.slice(0, MAX_CODES)) {
      if (typeof c === "string") add.run(userId, kind, c);
    }
  }
}

export function removeFavorite(
  db: Db,
  userId: number,
  kind: string,
  code: string,
) {
  db.prepare(
    "DELETE FROM favorites WHERE user_id = ? AND kind = ? AND code = ?",
  )
    .run(userId, kind, code);
}

// shortcut: essais comptés par IP et en mémoire, avec un seul proxy devant (`trust proxy` dans main.ts) ; en ajouter un
// autre (Cloudflare...) demande d'augmenter ce nombre.
const MAX_TRIES = 20, WINDOW_MS = 15 * 60_000;
const tries = new Map<string, { n: number; until: number }>();
/** Compte un essai de connexion ou d'inscription ; vrai au-delà de 20 par IP en 15 min. */
export function tooManyTries(ip: string, now = Date.now()): boolean {
  for (const [k, t] of tries) if (t.until <= now) tries.delete(k);
  const t = tries.get(ip) ?? { n: 0, until: now + WINDOW_MS };
  tries.set(ip, t);
  return ++t.n > MAX_TRIES;
}
