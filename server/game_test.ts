import { assert, assertEquals } from "@std/assert";
import { type Db, openDb } from "./db.ts";
import {
  addRides,
  addVisits,
  buy,
  catchLines,
  championships,
  changeBet,
  duelOf,
  duelWon,
  entryFor,
  entryOf,
  gameOf,
  indexAt,
  openDuel,
  placeBet,
  pointsOf,
  reportResult,
  saveDays,
  savedDays,
  saveIndex,
  settleBets,
  settleDuels,
  wear,
} from "./game.ts";
import { onSite } from "../shared/rides.ts";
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
  db.prepare(
    "INSERT INTO bets (user_id, kind, start, ligne, stake, won) VALUES (?, ?, ?, ?, ?, ?)",
  )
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
  assertEquals(pointsOf(db, 1, NOW), 60);
  bet(db, 1, "jour", "2026-12-31", "1", 20);
  assertEquals(pointsOf(db, 1, NOW), 40);
  db.exec("UPDATE bets SET won = 50");
  assertEquals(pointsOf(db, 1, NOW), 90);
  db.exec(
    "INSERT INTO duels (user_id, at, stake, pupitre, ligne, course, stop_code, guess_at, model_at, optymo_at) VALUES (1, '', 10, '', '', '', '', '', '', '')",
  );
  assertEquals(pointsOf(db, 1, NOW), 80);
  db.exec("UPDATE duels SET won = 30");
  assertEquals(pointsOf(db, 1, NOW), 110);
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
    fee: 5,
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
  assertEquals(pointsOf(db, 1, NOW), 950);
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
  assertEquals(pointsOf(db, 1, NOW), 690);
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
  assertEquals(wons(db), [29, 29, 0]); // 65 moins 2 de commission par mise
  settleBets(db, "2027-01-01");
  assertEquals(wons(db), [29, 29, 0]); // 65 moins 2 de commission par mise
  bet(db, 1, "jour", "2027-01-01", "1", 20);
  settleBets(db, "2027-01-02");
  assertEquals(wons(db), [29, 29, 0, 19]); // la commission ne revient pas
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
  assertEquals(wons(db), [0, 0, 77, 0, 45]);
});

Deno.test("jeu : ligne non classée remboursée, compte supprimé sans gain", () => {
  const db = openDb(":memory:");
  save(db, [...usualRows, ...day("2026-12-31")]);
  bet(db, null, "jour", "2026-12-31", "1", 20);
  bet(db, 1, "jour", "2026-12-31", "1", 20);
  bet(db, 2, "jour", "2026-12-31", "3", 30);
  settleBets(db, "2027-01-01");
  assertEquals(wons(db), [0, 36, 30]);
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
  assertEquals(wons(db), [20, 23, null]); // le 31, sans données, est remboursé
  settleBets(db, "2027-01-05"); // période du jour même : pas finie
  assertEquals(wons(db), [20, 23, null]);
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
  assertEquals([jour.current.pot, jour.current.players], [76, 2]);
  assertEquals([jour.entry.pot, jour.entry.players], [76, 2]);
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
  assertEquals([later.entry.pot, later.entry.players], [18, 1]);
  assertEquals(later.current.pot, 76);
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
  stake?: unknown,
) =>
  openDuel(
    db,
    1,
    bus,
    minutes,
    now + ours * MIN,
    now + optymo * MIN,
    now,
    stake,
  );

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
  assertEquals(pointsOf(db, 1, NOW), 90);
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
    full.exec("UPDATE duels SET won = 10 WHERE won IS NULL");
  }
  refused(open(full)); // version précédente du site : mise de 10, sans les frais
  for (let i = 0; i < 5; i++) {
    const id = open(full, 8, 10, 12, NOW, 15);
    assertEquals(typeof id, "number", `duel ${i + 6}`);
    assertEquals(duelOf(full, id as number, 1)!.stake, 15);
    full.exec("UPDATE duels SET won = 10 WHERE won IS NULL");
  }
  assertEquals(pointsOf(full, 1, NOW), 75); // égalités : seuls les frais sont perdus
  refused(open(full, 8, 10, 12, NOW, 15));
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
  const points = pointsOf(db, 1, NOW);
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
  assertEquals(pointsOf(db, 1, NOW), points);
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

Deno.test("jeu : une visite trouve une ligne ou une station, sans compter de voyage", () => {
  const db = openDb(":memory:");
  user(db, 1);
  db.exec("INSERT INTO bike_stations VALUES ('st_a', 'A', 0, 0, 10)");
  const bus = { kind: "ligne", code: "1" },
    bike = { kind: "prise", code: "st_a" };
  const none = { n: 0, seconds: 0, meters: 0 };
  addVisits(db, 1, [bus, bike, bus, null, { kind: "autre", code: "1" }, {
    kind: "prise",
    code: "st_z",
  }, { kind: "ligne", code: 1 }]);
  for (const bad of [undefined, null, "x", {}]) addVisits(db, 1, bad);
  const rides = () => gameOf(db, 1, NOW).rides.map((r) => ({ ...r }));
  assertEquals(rides(), [{ ...bus, ...none }, { ...bike, ...none }]);
  assertEquals(gameOf(db, 1, NOW).caught.map((c) => [c.ligne, c.n]), [[
    "1",
    0,
  ]]);
  // Un vrai voyage s'ajoute ensuite, et une nouvelle visite ne l'efface pas.
  const ride = { ...bus, seconds: 600, meters: 3000 };
  addRides(db, 1, [{ id: crypto.randomUUID(), rides: [ride] }]);
  addVisits(db, 1, [bus]);
  assertEquals(rides()[0], { ...ride, n: 1 });
});

Deno.test("visite : station à 100 m, bus à 200 m, position précise", () => {
  const at = { lat: 47.64, lng: 6.86, accuracy: 20 };
  const north = (m: number) => ({ lat: 47.64 + m / 111_195, lng: 6.86 });
  const bus = (ligne: string, m: number, estimated: number | null = null) => ({
    ...north(m),
    ligne,
    parked: false,
    estimated: estimated === null ? null : north(estimated),
  });
  const a = { code: "st_a", ...north(90) }, b = { code: "st_b", ...north(40) };
  const buses = [
    bus("1", 150),
    bus("1", 50),
    bus("2", 400, 100), // c'est la place estimée qui compte
    bus("3", 50, 300),
    { ...bus("4", 10), parked: true },
  ];
  const found = onSite(at, [a, b], buses)!;
  assertEquals([found.station, found.lignes.sort()], [b, ["1", "2"]]);
  assertEquals(onSite(at, [{ code: "st_c", ...north(120) }], []), {
    station: null,
    lignes: [],
  });
  assertEquals(onSite({ ...at, accuracy: 150 }, [a], buses), null);
});

/** Donne `n` points à l'instant `at`. */
const creditAt = (db: Db, userId: number, n: number, at: string) =>
  db.prepare(
    "INSERT INTO duels (user_id, at, stake, pupitre, ligne, course, stop_code, guess_at, model_at, optymo_at, won) VALUES (?, ?, 0, '', '', '', '', '', '', '', ?)",
  ).run(userId, at, n);

Deno.test("jeu : le solde repart de zéro au trimestre, pas les achats", () => {
  const db = openDb(":memory:");
  user(db, 1);
  creditAt(db, 1, 1000, "2027-03-01T10:00:00.000Z");
  const before = ms("2027-03-31T21:59:00.000Z"); // 23 h 59 à Paris
  const after = ms("2027-03-31T22:00:00.000Z");
  const place = { kind: "jour", ligne: "1", price: 999, start: "2027-04-01" };
  assertEquals(placeBet(db, 1, place, ["1"], before), null);
  assertEquals(buy(db, 1, { item: "bus:carre", price: 300 }, before), null);
  // Ouvert dans l'ancienne saison, réglé dans la nouvelle : il y reste.
  creditAt(db, 1, 30, "2027-03-31T21:50:00.000Z");
  assertEquals(pointsOf(db, 1, before), 710);
  assertEquals(pointsOf(db, 1, after), 0);
  assertEquals(gameOf(db, 1, after).owned, ["bus:carre"]);
  assertEquals(gameOf(db, 1, before).seasonEnd, "2027-03-31");
  assertEquals(gameOf(db, 1, after).seasonEnd, "2027-06-30");
  // La première saison garde les points de décembre.
  credit(db, 1, 7);
  assertEquals(pointsOf(db, 1, before), 717);
  // Mise payée en mars, gain reçu en avril.
  const days = daysOf("2027-03-01", "2027-03-31").flatMap((d) => [
    row(d, "1", 200),
    row(d, "2", 200),
  ]);
  save(db, [...days, ...day("2027-04-01")]);
  settleBets(db, "2027-04-02");
  assertEquals(pointsOf(db, 1, ms("2027-04-02T10:00:00.000Z")), 18);
});

Deno.test("jeu : indice des prix, médiane des comptes actifs", () => {
  const db = openDb(":memory:");
  const active = (id: number, points: number) => {
    user(db, id);
    report(db, id, "2026-12-30T10:00:00.000Z"); // 10 points
    credit(db, id, points - 10);
  };
  for (const [i, n] of [100, 1000, 1000, 5000].entries()) active(i + 1, n);
  user(db, 9), credit(db, 9, 90_000); // aucun signalement : pas actif
  saveIndex(db, NOW - 24 * 60 * MIN);
  assertEquals(indexAt(db, "2026-12-30", NOW), 1); // 4 comptes seulement
  active(5, 1130);
  saveIndex(db, NOW);
  assertEquals(indexAt(db, "2026-12-31", NOW), 2);
  credit(db, 1, 9000), credit(db, 2, 9000);
  saveIndex(db, NOW + MIN); // une fois par jour
  assertEquals(indexAt(db, "2027-01-05", NOW), 2); // le dernier connu
  assertEquals(gameOf(db, 1, NOW).index, 2);

  // Inscriptions du 31 ouvertes le 30 : indice 1 ; celles du 1er ouvertes le 31 : indice 2, puis figé.
  assertEquals(entryFor(db, "jour", NOW).price, 50);
  const next = entryFor(db, "jour", ms("2026-12-31T15:00:00.000Z"));
  assertEquals([next.start, next.price, next.fee], ["2027-01-01", 40, 10]);
  db.exec(
    "INSERT INTO price_index VALUES ('2027-01-01', 1), ('2027-03-31', 4)",
  );
  assertEquals(
    entryFor(db, "jour", ms("2027-01-01T05:00:00.000Z")).price,
    40,
  );
  // Nouvelle saison : retour à 1, même pour des inscriptions ouvertes avant.
  assertEquals(
    entryFor(db, "jour", ms("2027-03-31T21:59:00.000Z")).price,
    80,
  );
  assertEquals(
    entryFor(db, "jour", ms("2027-03-31T22:01:00.000Z")).price,
    20,
  );
});

Deno.test("jeu : changer de ligne ne coûte jamais moins que s'inscrire tard", () => {
  const db = openDb(":memory:");
  user(db, 1);
  credit(db, 1, 1000);
  const body = { kind: "jour", ligne: "1", price: 20, start: "2026-12-31" };
  const dawn = ms("2026-12-31T05:00:00.000Z");
  const change = (b: object, now = NOW) =>
    changeBet(db, 1, { ...body, ...b }, ["1", "2"], now);
  assertEquals(typeof change({ ligne: "2", price: 999 }), "string"); // pas inscrit
  assertEquals(placeBet(db, 1, body, ["1", "2"], dawn), null);
  assertEquals(typeof change({ price: 999 }), "string"); // même ligne
  assertEquals(typeof change({ ligne: "9", price: 999 }), "string");
  assertEquals(typeof change({ ligne: "2", price: 34 }), "string"); // 50 - 20 + 5
  assertEquals(pointsOf(db, 1, NOW), 980);
  assertEquals(change({ ligne: "2", price: 35 }), null);
  assertEquals(pointsOf(db, 1, NOW), 945);
  assertEquals(
    { ...db.prepare("SELECT ligne, stake FROM bets").get() },
    { ligne: "2", stake: 20 },
  );
  const closed = ms("2026-12-31T15:00:00.000Z");
  assertEquals(typeof change({ ligne: "1", price: 999 }, closed), "string");
  assertEquals(gameOf(db, 1, NOW).owned, []); // pas un article
});

Deno.test("jeu : boutique, achats, refus et articles portés", () => {
  const db = openDb(":memory:");
  user(db, 1);
  report(db, 1, "2026-12-30T10:00:00.000Z", 1, 1, "4"); // ligne trouvée, 10 points
  credit(db, 1, 990);
  const get = (item: unknown, price: unknown = 9999) =>
    buy(db, 1, { item, price }, NOW);
  for (
    const bad of [
      "bus:rond",
      "ligne",
      "cadre:4",
      "cadre:4:bois",
      "cadre:4:argent:x",
      "cadre:5:argent", // ligne non trouvée
      "cadre:4:or", // argent d'abord
      "titre:legende", // trop cher
      null,
    ]
  ) assertEquals(typeof get(bad), "string", String(bad));
  assertEquals(typeof get("bus:carre", 299), "string");
  assertEquals(typeof buy(db, 1, null, NOW), "string");
  assertEquals(pointsOf(db, 1, NOW), 1000);
  assertEquals(get("bus:carre"), null); // au prix du serveur
  assertEquals(typeof get("bus:carre"), "string"); // déjà acheté
  assertEquals([get("cadre:4:argent"), get("cadre:4:or")], [null, null]);
  assertEquals(pointsOf(db, 1, NOW), 350);
  const worn = () => gameOf(db, 1, NOW).worn;
  assertEquals(worn(), { bus: "bus:carre" });
  assertEquals(wear(db, 1, { kind: "bus", item: null }), null);
  assertEquals(worn(), {});
  assertEquals(wear(db, 1, { kind: "bus", item: "bus:carre" }), null);
  for (
    const bad of [
      { kind: "bus", item: "bus:etoile" },
      { kind: "titre", item: "bus:carre" },
      { kind: "cadre", item: "cadre:4:or" },
      null,
    ]
  ) assertEquals(typeof wear(db, 1, bad), "string");
  assertEquals(worn(), { bus: "bus:carre" });
});

Deno.test("jeu : une base d'avant les saisons garde ses paris", () => {
  const file = `data/test-paris-${crypto.randomUUID()}.db`;
  try {
    const old = openDb(file);
    old.exec(`
      DROP TABLE bets;
      CREATE TABLE bets (user_id INTEGER, kind TEXT NOT NULL, start TEXT NOT NULL, ligne TEXT NOT NULL,
        stake INTEGER NOT NULL, won INTEGER, UNIQUE (user_id, kind, start));
      INSERT INTO bets VALUES (1, 'jour', '2026-12-31', '1', 20, 50);`);
    old.close();
    const db = openDb(file);
    assertEquals(pointsOf(db, 1, NOW), 30);
    db.close();
  } finally {
    for (const end of ["", "-wal", "-shm"]) {
      try {
        Deno.removeSync(file + end);
      } catch { /* absent */ }
    }
  }
});
