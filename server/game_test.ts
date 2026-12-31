import { assert, assertEquals } from "@std/assert";
import { type Db, openDb } from "./db.ts";
import {
  addRides,
  catchLines,
  championships,
  duelOf,
  duelWon,
  entryOf,
  gameOf,
  openDuel,
  placeBet,
  pointsOf,
  reportResult,
  saveDays,
  savedDays,
  settleBets,
  settleDuels,
} from "./game.ts";
import type { LineDay } from "./punctuality.ts";

const MIN = 60_000;
const ms = (s: string) => Date.parse(s);
const iso = (t: number) => new Date(t).toISOString();
const NOW = ms("2026-12-31T10:00:00.000Z");

const user = (db: Db, id: number) =>
  db.prepare("INSERT INTO users VALUES (?, ?, 'x', 'x', 0)").run(id, `u${id}`);
/** Signalement à `at` ; rend son id. */
const report = (
  db: Db,
  userId: number | null,
  at: string,
  verdict: number | null = 1,
  present = 1,
  ligne = "1",
  pupitre = "p",
  stop = "b",
) =>
  Number(
    db.prepare(
      "INSERT INTO reports VALUES (NULL, ?, ?, ?, ?, 'C', 'S1', ?, ?, 0.3, ?)",
    ).run(at, stop, pupitre, ligne, present, userId, verdict).lastInsertRowid,
  );
/** Donne `n` points par un vieux duel gagné (les duels n'entrent dans aucune cagnotte). */
const credit = (db: Db, userId: number, n: number) =>
  db.prepare(
    "INSERT INTO duels (user_id, at, stake, pupitre, ligne, course, stop_code, guess_at, model_at, optymo_at, won) VALUES (?, '2000-01-01', 0, '', '', '', '', '', '', '', ?)",
  ).run(userId, n);
const bet = (
  db: Db,
  userId: number | null,
  kind: string,
  start: string,
  ligne: string,
  stake = 20,
  won: number | null = null,
) =>
  db.prepare("INSERT INTO bets VALUES (?, ?, ?, ?, ?, ?)")
    .run(userId, kind, start, ligne, stake, won);
const wons = (db: Db) =>
  db.prepare("SELECT won FROM bets ORDER BY rowid").all().map((r) => r.won);

/** Les jours de `from` à `to` compris. */
function daysOf(from: string, to: string) {
  const out = [];
  let d = Temporal.PlainDate.from(from);
  for (; d.toString() <= to; d = d.add({ days: 1 })) out.push(d.toString());
  return out;
}
/** Un jour d'une ligne : `ok` bus à l'heure sur `n` passages. */
const row = (day: string, ligne: string, ok: number, n = 300): LineDay => ({
  day,
  ligne,
  early: 0,
  ok,
  late: n - ok,
});
/** Décembre jusqu'au 30 : lignes 1 et 2 à 200 sur 300, ligne 3 avec 100 passages. */
const usualRows = daysOf("2026-12-01", "2026-12-30").flatMap((d) => [
  row(d, "1", 200),
  row(d, "2", 200),
  row(d, "3", 50, 100),
]);
/** Un jour où la ligne 1 est première, la 2 dernière, la 3 non classée. */
const day = (d: string) => [
  row(d, "1", 270),
  row(d, "2", 150),
  row(d, "3", 100, 100),
];
const save = (db: Db, rows: LineDay[]) =>
  saveDays(db, rows.map((r) => ({ ...r, hour: "10" })), "2027-12-31");

Deno.test("jeu : points des signalements confirmés, des paris et des duels", () => {
  const db = openDb(":memory:");
  user(db, 1);
  for (let i = 0; i < 7; i++) report(db, 1, `2026-12-29T10:0${i}:00.000Z`);
  report(db, 1, "2026-12-30T10:00:00.000Z");
  report(db, 1, "2026-12-30T11:00:00.000Z", 0);
  report(db, 1, "2026-12-30T12:00:00.000Z", null);
  report(db, 1, "2026-12-30T13:00:00.000Z", 1, 0);
  assertEquals(pointsOf(db, 1), 60);
  bet(db, 1, "jour", "2026-12-31", "1", 20);
  assertEquals(pointsOf(db, 1), 40);
  db.exec("UPDATE bets SET won = 50");
  assertEquals(pointsOf(db, 1), 90);
  db.exec(
    "INSERT INTO duels (user_id, at, stake, pupitre, ligne, course, stop_code, guess_at, model_at, optymo_at) VALUES (1, '', 10, '', '', '', '', '', '', '')",
  );
  assertEquals(pointsOf(db, 1), 80);
  db.exec("UPDATE duels SET won = 30");
  assertEquals(pointsOf(db, 1), 110);
});

Deno.test("jeu : résultat d'un signalement, points à son auteur pour les 5 premiers du jour", () => {
  const db = openDb(":memory:");
  user(db, 1), user(db, 2);
  const pending = report(db, 1, "2026-12-29T09:00:00.000Z", null);
  assertEquals(reportResult(db, pending, 1), { verdict: null, points: 0 });
  const ids = [0, 1, 2, 3, 4, 5].map((i) =>
    report(db, 1, `2026-12-30T10:0${i}:00.000Z`)
  );
  assertEquals(ids.map((id) => reportResult(db, id, 1)!.points), [
    10,
    10,
    10,
    10,
    10,
    0,
  ]);
  assertEquals(reportResult(db, ids[0], 2), { verdict: 1, points: 0 });
  assertEquals(reportResult(db, ids[0], null), { verdict: 1, points: 0 });
  assertEquals(reportResult(db, 999, 1), null);
});

const entry = (kind: "jour" | "semaine" | "mois", at: string) =>
  entryOf(kind, ms(at));

Deno.test("jeu : inscription du jour, de la semaine et du mois", () => {
  const first = entry("jour", "2026-12-31T05:00:00.000Z");
  assertEquals(first, {
    start: "2026-12-31",
    end: "2026-12-31",
    price: 20,
    rises: "2026-12-31T05:25:00.000Z",
    closes: "2026-12-31T15:00:00.000Z",
  });
  assertEquals(entry("jour", "2026-12-31T10:00:00.000Z").price, 50);
  const last = entry("jour", "2026-12-31T14:59:00.000Z");
  assertEquals([last.price, last.rises], [80, null]);
  const next = entry("jour", "2026-12-31T15:00:00.000Z");
  assertEquals([next.start, next.price], ["2027-01-01", 20]);
  const night = entry("jour", "2026-12-31T00:30:00.000Z");
  assertEquals([night.start, night.price], ["2026-12-31", 20]);

  const week = entry("semaine", "2026-12-31T10:00:00.000Z");
  assertEquals([week.start, week.end, week.closes], [
    "2026-12-28",
    "2027-01-03",
    "2027-01-01T15:00:00.000Z",
  ]);
  assertEquals(entry("semaine", "2026-12-28T05:00:00.000Z").price, 50);
  const nextWeek = entry("semaine", "2027-01-01T15:00:00.000Z");
  assertEquals([nextWeek.start, nextWeek.price], ["2027-01-04", 50]);

  const month = entry("mois", "2026-12-02T10:00:00.000Z");
  assertEquals([month.start, month.end, month.closes], [
    "2026-12-01",
    "2026-12-31",
    "2026-12-21T15:00:00.000Z",
  ]);
  assertEquals(entry("mois", "2026-12-01T05:00:00.000Z").price, 100);
  const nextMonth = entry("mois", "2026-12-21T15:00:00.000Z");
  assertEquals([nextMonth.start, nextMonth.end, nextMonth.price], [
    "2027-01-01",
    "2027-01-31",
    100,
  ]);
});

Deno.test("jeu : le prix monte de 5 à l'heure annoncée", () => {
  const cases = [
    ["jour", "2026-12-31T05:00", "2026-12-31T08:13", "2026-12-31T13:00"],
    ["semaine", "2026-12-28T05:00", "2026-12-29T12:00", "2026-12-31T22:00"],
    ["mois", "2026-12-01T05:00", "2026-12-09T12:00", "2026-12-20T22:00"],
  ] as const;
  for (const [kind, ...instants] of cases) {
    for (const at of instants) {
      const e = entry(kind, `${at}:00.000Z`);
      const rises = ms(e.rises!);
      assertEquals(entryOf(kind, rises - 1000).price, e.price, `${kind} ${at}`);
      assertEquals(
        entryOf(kind, rises + 1000).price,
        e.price + 5,
        `${kind} ${at}`,
      );
    }
  }
});

Deno.test("jeu : jour du passage à l'heure d'été", () => {
  // Le 28/03/2027, 6 h et 21 h sont à UTC+2 : fermeture 10 h après 04:00Z, à 16 h de Paris.
  const e = entry("jour", "2027-03-28T04:00:00.000Z");
  assertEquals([e.start, e.price, e.closes], [
    "2027-03-28",
    20,
    "2027-03-28T14:00:00.000Z",
  ]);
  // La semaine perd une heure : 158 h, fermeture aux deux tiers (105 h 20) après le lundi 05:00Z.
  assertEquals(
    entry("semaine", "2027-03-22T05:00:00.000Z").closes,
    "2027-03-26T14:20:00.000Z",
  );
});

Deno.test("jeu : inscription au prix du serveur, refus sans rien inscrire", () => {
  const db = openDb(":memory:");
  user(db, 1), user(db, 2);
  credit(db, 1, 1000);
  credit(db, 2, 49);
  const count = () => wons(db).length;
  const body = {
    kind: "jour",
    ligne: "1",
    price: 50,
    start: "2026-12-31",
  };
  const place = (b: unknown, id = 1) => placeBet(db, id, b, ["1", "2"], NOW);
  for (
    const bad of [
      { ...body, kind: "an" },
      { ...body, ligne: "9" },
      { ...body, price: 45 },
      { ...body, start: "2026-12-30" },
      null,
    ]
  ) assertEquals(typeof place(bad), "string", JSON.stringify(bad));
  assertEquals(typeof place(body, 2), "string"); // 49 points pour 50
  assertEquals(count(), 0);
  assertEquals(place({ ...body, price: 999 }), null);
  assertEquals(pointsOf(db, 1), 950);
  assertEquals(typeof place({ ...body, ligne: "2" }), "string"); // choix définitif
  assertEquals(count(), 1);
  // Jeudi 10 h UTC : 77 h sur 106, 50 x (1 + 3 x 77/106) = 159, soit 160. Le mois est fermé : janvier, 100.
  assertEquals(
    place({ ...body, kind: "semaine", price: 160, start: "2026-12-28" }),
    null,
  );
  assertEquals(
    place({ ...body, kind: "mois", price: 100, start: "2027-01-01" }),
    null,
  );
  assertEquals(pointsOf(db, 1), 690);
});

Deno.test("jeu : ponctualité enregistrée par jour et ligne, jamais réécrite", () => {
  const db = openDb(":memory:");
  const r = (day: string, hour: string, ligne = "1") => ({
    day,
    hour,
    ligne,
    early: 1,
    ok: 2,
    late: 3,
  });
  saveDays(
    db,
    [
      r("2026-12-30", "08"),
      r("2026-12-30", "09"),
      r("2026-12-30", "08", "2"),
      r("2026-12-31", "08"),
    ],
    "2026-12-31",
  );
  const expected = [
    { day: "2026-12-30", ligne: "1", early: 2, ok: 4, late: 6 },
    { day: "2026-12-30", ligne: "2", early: 1, ok: 2, late: 3 },
  ];
  const saved = () => savedDays(db).map((x) => ({ ...x }));
  assertEquals(saved(), expected);
  saveDays(db, [r("2026-12-30", "10")], "2026-12-31");
  assertEquals(saved(), expected);
});

Deno.test("jeu : cagnotte partagée, reste reporté au même championnat", () => {
  const db = openDb(":memory:");
  save(db, [...usualRows, ...day("2026-12-31"), ...day("2027-01-01")]);
  bet(db, 1, "jour", "2026-12-31", "1", 20);
  bet(db, 2, "jour", "2026-12-31", "1", 20);
  bet(db, 3, "jour", "2026-12-31", "2", 25);
  settleBets(db, "2027-01-01");
  assertEquals(wons(db), [32, 32, 0]);
  settleBets(db, "2027-01-01");
  assertEquals(wons(db), [32, 32, 0]);
  bet(db, 1, "jour", "2027-01-01", "1", 20);
  settleBets(db, "2027-01-02");
  assertEquals(wons(db), [32, 32, 0, 21]);
});

Deno.test("jeu : sans gagnant, la cagnotte passe à la période suivante de même sorte", () => {
  const db = openDb(":memory:");
  const week = daysOf("2026-12-28", "2027-01-03").flatMap(day);
  save(db, [...usualRows.filter((r) => r.day < "2026-12-28"), ...week]);
  bet(db, 1, "jour", "2026-12-31", "2", 20);
  bet(db, 2, "jour", "2026-12-31", "2", 25);
  bet(db, 1, "jour", "2027-01-01", "1", 20);
  bet(db, 2, "jour", "2027-01-01", "2", 20);
  bet(db, 1, "semaine", "2026-12-28", "1", 50);
  settleBets(db, "2027-01-04");
  assertEquals(wons(db), [0, 0, 85, 0, 50]);
});

Deno.test("jeu : ligne non classée remboursée, compte supprimé sans gain", () => {
  const db = openDb(":memory:");
  save(db, [...usualRows, ...day("2026-12-31")]);
  bet(db, null, "jour", "2026-12-31", "1", 20);
  bet(db, 1, "jour", "2026-12-31", "1", 20);
  bet(db, 2, "jour", "2026-12-31", "3", 30);
  settleBets(db, "2027-01-01");
  assertEquals(wons(db), [0, 40, 30]);
});

Deno.test("jeu : sans le dernier jour, la période attend 48 h, et les suivantes avec elle", () => {
  const db = openDb(":memory:");
  save(db, [...usualRows, ...day("2027-01-01")]); // le 31 manque
  bet(db, 1, "jour", "2026-12-31", "1", 20);
  bet(db, 1, "jour", "2027-01-01", "1", 25);
  bet(db, 1, "jour", "2027-01-05", "1", 20);
  for (const today of ["2027-01-01", "2027-01-02"]) {
    settleBets(db, today);
    assertEquals(wons(db), [null, null, null], today);
  }
  settleBets(db, "2027-01-03");
  assertEquals(wons(db), [20, 25, null]);
  settleBets(db, "2027-01-05"); // période du jour même : pas finie
  assertEquals(wons(db), [20, 25, null]);
});

Deno.test("jeu : les trois championnats, leurs périodes et leurs cagnottes", () => {
  const db = openDb(":memory:");
  const rows = [
    ...usualRows.filter((r) => r.ligne !== "3"),
    ...daysOf("2026-12-01", "2026-12-30").map((d) => row(d, "3", 60, 120)),
    ...day("2026-12-31").slice(0, 2),
    row("2026-12-31", "3", 60, 120),
  ];
  bet(db, 1, "jour", "2026-12-29", "2", 35, 0); // report de 35
  bet(db, 1, "jour", "2026-12-31", "1", 20);
  bet(db, 2, "jour", "2026-12-31", "2", 25);
  bet(db, 1, "jour", "2027-01-01", "1", 20);
  const c = championships(db, rows, NOW);
  assertEquals(c.all.map((x) => x.kind), ["jour", "semaine", "mois"]);
  assertEquals(
    c.all.map((x) => [x.current.start, x.current.end]),
    [["2026-12-31", "2026-12-31"], ["2026-12-28", "2027-01-03"], [
      "2026-12-01",
      "2026-12-31",
    ]],
  );
  assertEquals(
    c.all.map((x) => [x.last.start, x.last.end]),
    [["2026-12-30", "2026-12-30"], ["2026-12-21", "2026-12-27"], [
      "2026-11-01",
      "2026-11-30",
    ]],
  );
  const [jour] = c.all;
  assertEquals([jour.current.pot, jour.current.players], [80, 2]);
  assertEquals([jour.entry.pot, jour.entry.players], [80, 2]);
  assertEquals(jour.current.rows.map((r) => r.ligne), ["1", "2"]);
  assertEquals(c.lines, ["1", "2"]);
  // Tôt le matin, quelques passages aujourd'hui ne retirent aucune ligne du choix.
  const early = rows.map((r) =>
    r.day === "2026-12-31" ? { ...r, early: 0, ok: 5, late: 0 } : r
  );
  assertEquals(championships(db, early, NOW).lines, ["1", "2"]);
  const later = championships(db, rows, ms("2026-12-31T16:00:00.000Z"))
    .all[0];
  assertEquals(later.entry.start, "2027-01-01");
  assertEquals([later.entry.pot, later.entry.players], [20, 1]);
  assertEquals(later.current.pot, 80);
});

Deno.test("jeu : gain d'un duel selon les prévisions battues", () => {
  assertEquals(duelWon(100, 101, 103, 95), 30);
  assertEquals(duelWon(100, 102, 103, 101), 10);
  assertEquals(duelWon(100, 110, 103, 101), 0);
  assertEquals(duelWon(100, 102, 98, 102), 0); // à égalité avec les deux
});

const bus = { pupitre: "p", ligne: "1", course: "C", stop_code: "b" };
const open = (
  db: Db,
  minutes: unknown = 8,
  ours = 10,
  optymo = 12,
  now = NOW,
) => openDuel(db, 1, bus, minutes, now + ours * MIN, now + optymo * MIN, now);

Deno.test("jeu : ouverture d'un duel, heures à la minute", () => {
  const db = openDb(":memory:");
  user(db, 1);
  credit(db, 1, 100);
  const id = open(db, 8, 10.4, 11.6);
  assertEquals(typeof id, "number");
  assertEquals({ ...duelOf(db, id as number, 1) }, {
    won: null,
    passed_at: null,
    guess_at: "2026-12-31T10:08:00.000Z",
    model_at: "2026-12-31T10:10:00.000Z",
    optymo_at: "2026-12-31T10:12:00.000Z",
    ligne: "1",
    stake: 10,
  });
  assertEquals(duelOf(db, id as number, 2), null);
  assertEquals(pointsOf(db, 1), 90);
});

Deno.test("jeu : duels refusés", () => {
  const fresh = (points = 100) => {
    const db = openDb(":memory:");
    user(db, 1);
    credit(db, 1, points);
    return db;
  };
  const refused = (r: number | string) => assertEquals(typeof r, "string");
  for (const m of [1.5, -1, 61, "5", null]) refused(open(fresh(), m));
  for (const m of [0, 60]) assertEquals(typeof open(fresh(), m), "number");
  for (const w of [2, 21]) refused(open(fresh(), 8, w));
  for (const w of [3, 20]) assertEquals(typeof open(fresh(), 8, w), "number");
  refused(open(fresh(9)));

  const busy = fresh();
  assertEquals(typeof open(busy), "number");
  refused(open(busy)); // un duel déjà ouvert

  const reported = fresh();
  report(reported, null, iso(NOW - MIN), null);
  refused(open(reported));

  const full = fresh();
  for (let i = 0; i < 5; i++) {
    assertEquals(typeof open(full), "number", `duel ${i + 1}`);
    full.exec("UPDATE duels SET won = 10");
  }
  refused(open(full));
});

const pass = (db: Db, at: number, stop = "b", course = "C") =>
  db.prepare("INSERT INTO arrivals VALUES ('p', '1', ?, 'S1', ?, ?)")
    .run(course, stop, iso(at));
const duelState = (db: Db, id: number) => {
  const d = duelOf(db, id, 1)!;
  return [d.won, d.passed_at];
};
function duel() {
  const db = openDb(":memory:");
  user(db, 1);
  credit(db, 1, 100);
  return { db, id: open(db) as number };
}

Deno.test("jeu : duel réglé au premier passage du bus après lui", () => {
  const { db, id } = duel();
  pass(db, NOW - 20 * MIN);
  pass(db, NOW + 2 * MIN, "a");
  pass(db, NOW + 3 * MIN, "b", "D");
  settleDuels(db, NOW + 5 * MIN);
  assertEquals(duelState(db, id), [null, null]);
  pass(db, NOW + 8 * MIN);
  pass(db, NOW + 25 * MIN);
  settleDuels(db, NOW + 26 * MIN);
  assertEquals(duelState(db, id), [30, iso(NOW + 8 * MIN)]);
});

Deno.test("jeu : bus jamais vu, mise rendue 30 min après la dernière heure", () => {
  const { db, id } = duel();
  settleDuels(db, NOW + 42 * MIN);
  assertEquals(duelState(db, id), [null, null]);
  settleDuels(db, NOW + 43 * MIN);
  assertEquals(duelState(db, id), [10, null]);
});

Deno.test("jeu : un passage venu d'un signalement rend la mise", () => {
  const { db, id } = duel();
  pass(db, NOW + 8 * MIN);
  report(db, 1, iso(NOW + 8 * MIN), null);
  settleDuels(db, NOW + 9 * MIN);
  assertEquals(duelState(db, id), [10, null]);
});

Deno.test("jeu : un jour après, il ne reste du duel que le jour, la mise et le gain", () => {
  const { db, id } = duel();
  pass(db, NOW + 8 * MIN);
  settleDuels(db, NOW + 9 * MIN);
  const points = pointsOf(db, 1);
  assertEquals(points, 120);
  settleDuels(db, NOW + 25 * 60 * MIN);
  assertEquals(
    {
      ...db.prepare("SELECT * FROM duels WHERE id = ?").get(id),
    },
    {
      id,
      user_id: 1,
      at: "2026-12-31",
      stake: 10,
      pupitre: "",
      ligne: "",
      course: "",
      stop_code: "",
      guess_at: "",
      model_at: "",
      optymo_at: "",
      passed_at: null,
      won: 30,
    },
  );
  assertEquals(pointsOf(db, 1), points);
});

Deno.test("jeu : lignes prises en trajet et signalements confirmés", () => {
  const db = openDb(":memory:");
  user(db, 1);
  for (const [i, ligne] of ["1", "2", "3"].entries()) {
    db.prepare(
      "INSERT INTO lines (shape_id, ligne, path, updated_at) VALUES (?, ?, '[]', '')",
    ).run(`UN${i}`, ligne);
  }
  catchLines(db, 1, ["1", "2", "2", "99", 3, null]);
  for (const bad of [undefined, null, "3", { 0: "3" }]) catchLines(db, 1, bad);
  report(db, 1, "2026-12-30T10:00:00.000Z");
  report(db, 1, "2026-12-30T11:00:00.000Z");
  report(db, 1, "2026-12-30T12:00:00.000Z", 1, 1, "4");
  report(db, 1, "2026-12-30T13:00:00.000Z", 0, 1, "3");
  const caught = gameOf(db, 1, NOW).caught.map((c) => [c.ligne, c.n]).sort();
  assert(caught.length === 3, JSON.stringify(caught));
  assertEquals(caught, [["1", 2], ["2", 0], ["4", 1]]);
});

Deno.test("jeu : les paris du jour ne cachent pas celui du mois, ni un pari en attente", () => {
  const db = openDb(":memory:");
  user(db, 1);
  bet(db, 1, "mois", "2027-01-01", "1", 100, 300);
  bet(db, 1, "jour", "2027-01-02", "1", 20); // en attente, plus vieux que les autres
  for (let d = 10; d < 31; d++) bet(db, 1, "jour", `2027-01-${d}`, "2", 20, 0);
  const { bets, username } = gameOf(db, 1, NOW);
  assertEquals(username, "u1");
  assertEquals(bets.map((b) => [b.kind, b.start]), [
    ["jour", "2027-01-02"],
    ["jour", "2027-01-30"],
    ["jour", "2027-01-29"],
    ["jour", "2027-01-28"],
    ["mois", "2027-01-01"],
  ]);
});

Deno.test("jeu : les voyages confirmés s'ajoutent aux totaux, chaque trajet une fois", () => {
  const db = openDb(":memory:");
  user(db, 1);
  user(db, 2);
  // Aucun tracé pour la ligne 1 : son voyage compte quand même.
  for (const [shape, ligne] of [["UN3", "2"]]) {
    db.prepare(
      "INSERT INTO lines (shape_id, ligne, path, updated_at) VALUES (?, ?, '[]', '')",
    ).run(shape, ligne);
  }
  db.exec("INSERT INTO bike_stations VALUES ('st_a', 'A', 0, 0, 10)");
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const bus = { kind: "ligne", code: "1", seconds: 600, meters: 3000 };
  const bike = { kind: "prise", code: "st_a", seconds: 300, meters: 1200 };
  addRides(db, 1, [
    { id: id(1), rides: [bus, bike] },
    { id: id(1), rides: [bus] },
    { id: id(2), rides: [bus] },
  ]);
  addRides(db, 1, [{ id: id(2), rides: [bus] }]); // renvoyé après une coupure
  addRides(db, 2, [{ id: id(1), rides: [bus] }]);
  for (
    const bad of [
      { code: "autre" },
      { code: 1 },
      { kind: "autre" },
      { kind: "prise" }, // une ligne n'est pas une station
      { seconds: 0 },
      { seconds: 1.5 },
      { seconds: 90_000 },
      { meters: -1 },
      { meters: 1e9 },
      { meters: "3000" },
    ]
  ) {
    addRides(db, 1, [{
      id: crypto.randomUUID(),
      rides: [{ ...bus, ...bad }, null],
    }]);
  }
  for (const bad of [undefined, null, "x", [null], [{ rides: [bus] }]]) {
    addRides(db, 1, bad);
  }
  addRides(db, 1, [{ id: "court", rides: [bus] }, { id: id(3), rides: "x" }]);
  assertEquals(gameOf(db, 1, NOW).rides.map((r) => ({ ...r })), [
    { ...bus, n: 2, seconds: 1200, meters: 6000 },
    { ...bike, n: 1 },
  ]);
  assertEquals(gameOf(db, 2, NOW).rides.map((r) => ({ ...r })), [
    { ...bus, n: 1 },
  ]);
  // Une ligne prise est trouvée ; une station n'est pas une ligne.
  catchLines(db, 1, ["2"]);
  assertEquals(gameOf(db, 1, NOW).caught.map((c) => [c.ligne, c.n]), [
    ["1", 0],
    ["2", 0],
  ]);
});
