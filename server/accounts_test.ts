import { assert, assertEquals } from "@std/assert";
import {
  addFavorites,
  closeSession,
  listFavorites,
  login,
  openSession,
  register,
  removeFavorite,
  SESSION_MS,
  tooManyTries,
  userOf,
  validCredentials,
} from "./accounts.ts";
import { openDb } from "./db.ts";

Deno.test("comptes : inscription, connexion, pseudo déjà pris", async () => {
  const db = openDb(":memory:");
  const lea = (await register(db, "Lea", "motdepasse1"))!;
  assertEquals(await login(db, "lea", "motdepasse1"), lea);
  assertEquals(await login(db, "Lea", "motdepasse2"), null);
  assertEquals(await login(db, "inconnu", "motdepasse1"), null);
  assertEquals(await register(db, "LEA", "autremotdepasse"), null);
  assert(await login(db, "Lea", "motdepasse1")); // mot de passe d'origine intact
  assert(
    !JSON.stringify(db.prepare("SELECT * FROM users").all())
      .includes("motdepasse1"),
  );
});

Deno.test("comptes : pseudo et mot de passe acceptés", () => {
  assert(validCredentials("lea.b-1", "12345678"));
  for (
    const [u, p] of [
      ["le", "12345678"],
      ["lea b", "12345678"],
      ["lea", "1234567"],
      ["lea", "x".repeat(201)],
      ["lea", undefined],
      [{}, "12345678"],
    ]
  ) assert(!validCredentials(u, p));
});

Deno.test("comptes : session ouverte, expirée, fermée", async () => {
  const db = openDb(":memory:");
  const u = (await register(db, "lea", "motdepasse1"))!;
  const token = openSession(db, u.id, 0);
  assertEquals(userOf(db, token, SESSION_MS - 1), u);
  assertEquals(userOf(db, token, SESSION_MS), null);
  assertEquals(userOf(db, "", 0), null);
  assert(
    !JSON.stringify(db.prepare("SELECT * FROM sessions").all()).includes(token),
  );
  closeSession(db, token);
  assertEquals(userOf(db, token, 0), null);
});

Deno.test("comptes : favoris fusionnés, dans l'ordre, séparés par compte", () => {
  const db = openDb(":memory:");
  for (const c of ["a", "b", "c"]) {
    db.prepare("INSERT INTO stops VALUES (?, ?, 0, 0)").run(c, c);
  }
  db.prepare(
    "INSERT INTO bike_stations (code, nom, lat, lng) VALUES ('st_1', 'S', 0, 0)",
  ).run();
  for (const id of ["UN1", "UN2"]) { // deux tracés, une ligne
    db.prepare(
      "INSERT INTO lines (shape_id, ligne, path, updated_at) VALUES (?, '1', '[]', '')",
    ).run(id);
  }
  addFavorites(db, 1, { stops: ["c", "a"] });
  addFavorites(db, 1, {
    stops: ["a", "b", "inconnu", 3, null],
    bikes: ["st_1", "a"],
    lines: ["1", "UN1", "99"],
  });
  addFavorites(db, 2, { stops: ["a"] });
  for (const bad of [undefined, null, "x", { stops: "a" }]) {
    addFavorites(db, 2, bad);
  }
  assertEquals(listFavorites(db, 1), {
    stops: ["c", "a", "b"],
    bikes: ["st_1"],
    lines: ["1"],
  });
  removeFavorite(db, 1, "stops", "a");
  assertEquals(listFavorites(db, 1).stops, ["c", "b"]);
  assertEquals(listFavorites(db, 2), { stops: ["a"], bikes: [], lines: [] });
});

Deno.test("comptes : essais limités par IP", () => {
  for (let i = 0; i < 20; i++) assert(!tooManyTries("1.1.1.1", 0));
  assert(tooManyTries("1.1.1.1", 0));
  assert(!tooManyTries("2.2.2.2", 0));
  assert(!tooManyTries("1.1.1.1", 15 * 60_000));
});
