import { assert, assertEquals } from "@std/assert";
import {
  addFavorites,
  closeSession,
  deleteAccount,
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
  const token = openSession(db, u, 0)!;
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
  // Une liste démesurée est coupée : elle bloquerait le serveur.
  addFavorites(db, 3, { stops: [...Array(500).fill("z"), "a"] });
  assertEquals(listFavorites(db, 3).stops, []);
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

Deno.test("comptes : supprimé, il ne laisse rien à son nom et ne touche pas aux autres", async () => {
  const db = openDb(":memory:");
  const tables = (db.prepare(`
    SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c
    WHERE m.type = 'table' AND c.name = 'user_id'`).all() as { name: string }[])
    .map((t) => t.name);
  const owned = (id: number) =>
    tables.filter((t) =>
      db.prepare(`SELECT 1 FROM ${t} WHERE user_id = ?`).get(id)
    );
  const count = (table: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const users = [];
  for (const name of ["lea", "tom"]) {
    const u = (await register(db, name, "motdepasse1"))!;
    users.push(u);
    openSession(db, u);
    db.exec(`
      INSERT INTO favorites VALUES (${u.id}, 'stops', 'a');
      INSERT INTO places VALUES (${u.id}, 'maison', 'Rue A', 47, 6);
      INSERT INTO repeats (id, user_id, plan, state) VALUES (${u.id}, ${u.id}, '{}', '{"devices":[]}');
      INSERT INTO reports (at, stop_code, pupitre, ligne, course, shape_id, present, user_id, weight)
        VALUES ('', 'a', '1', '1', 'A', 'UN1', 1, ${u.id}, 1);
      INSERT INTO push_devices (id, endpoint, p256dh, auth, vapid_key, user_id, created_at)
        VALUES (${u.id}, 'https://a.fr/${u.id}', '', '', '', ${u.id}, '');
      INSERT INTO bets (user_id, kind, start, ligne, stake) VALUES (${u.id}, 'jour', '2026-12-31', '1', 20);
      INSERT INTO duels (user_id, at, stake, pupitre, ligne, course, stop_code, guess_at, model_at, optymo_at)
        VALUES (${u.id}, '', 10, '1', '1', 'A', 'a', '', '', '');
      INSERT INTO caught_lines VALUES (${u.id}, '1');
      INSERT INTO spent VALUES (${u.id}, '', 'bus:carre', 300);
      INSERT INTO worn VALUES (${u.id}, 'bus', 'bus:carre');
      INSERT INTO rides VALUES (${u.id}, 'ligne', '1', 1, 600, 3000);
      INSERT INTO ride_ids VALUES (${u.id}, 'x');
    `);
    // Une alerte de son trajet régulier, une autre demandée sur l'appareil.
    for (const repeat of [u.id, null]) {
      db.prepare(
        "INSERT INTO depart_alerts (device_id, start, plan, state, repeat_id) VALUES (?, '', '{}', '{}', ?)",
      ).run(u.id, repeat);
    }
    db.prepare(`
      INSERT INTO notifications (device_id, user_id, key, title, body, url, tag, urgency, created_at, expires_at)
      VALUES (?, ?, 'regulier|1|x', '', '', '', '', '', '', '')`)
      .run(u.id, u.id);
  }
  const [lea, tom] = users;
  assertEquals(owned(lea.id), tables); // une table ajoutée depuis manque ici, et sans doute à deleteAccount
  const pending = login(db, "lea", "motdepasse1");
  deleteAccount(db, lea.id);
  // Connexion en cours pendant la suppression : elle n'ouvre rien, même si un autre compte a déjà repris l'`id`.
  assertEquals(openSession(db, (await pending)!), null);
  assertEquals(owned(lea.id), []);
  assertEquals(owned(tom.id), tables);
  assertEquals(await login(db, "lea", "motdepasse1"), null);
  assertEquals(await login(db, "tom", "motdepasse1"), tom);
  assertEquals([count("reports"), count("push_devices")], [2, 2]);
  assertEquals(count("depart_alerts"), 3); // celle de l'appareil de Lea reste
  // Sa mise reste dans la cagnotte, sans auteur ; ses duels et ses lignes sont effacés.
  assertEquals([count("bets"), count("duels"), count("caught_lines")], [
    2,
    1,
    1,
  ]);
  assertEquals(count("bets WHERE user_id IS NULL"), 1);
  deleteAccount(db, tom.id);
  assertEquals((await register(db, "zoe", "motdepasse1"))!.id, lea.id); // `id` repris
  assertEquals(openSession(db, lea), null);
});

Deno.test("comptes : essais limités par IP", () => {
  for (let i = 0; i < 20; i++) assert(!tooManyTries("1.1.1.1", 0));
  assert(tooManyTries("1.1.1.1", 0));
  assert(!tooManyTries("2.2.2.2", 0));
  assert(!tooManyTries("1.1.1.1", 15 * 60_000));
});
