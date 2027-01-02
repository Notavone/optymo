import { assert, assertEquals } from "@std/assert";
import type {
  Repeat,
  Trip,
  TripAnswer,
  TripLeg,
  TripQuery,
} from "../shared/trips.ts";
import { isFor, register } from "./accounts.ts";
import { openDb } from "./db.ts";
import {
  addDepart,
  createDepartWatch,
  listDeparts,
  planOf,
  removeDepart,
} from "./departAlerts.ts";
import type { Live } from "./journeys.ts";
import { detachDevice } from "./notifications.ts";
import { listPlaces, removePlace, setPlace } from "./places.ts";
import {
  createRepeatWatch,
  listRepeats,
  nextTime,
  placeChanged,
  removeRepeat,
  saveRepeat,
} from "./repeats.ts";
import type { GtfsTrip, Timetable } from "./timetable.ts";

const MIN = 60_000;
/** Heure de Paris : `t("2026-12-24T08:20")`. */
const t = (s: string) =>
  Temporal.PlainDateTime.from(s).toZonedDateTime("Europe/Paris")
    .epochMilliseconds;
const iso = (x: number) => new Date(x).toISOString();
const paris = (x: number | string) =>
  Temporal.Instant.fromEpochMilliseconds(new Date(x).getTime())
    .toZonedDateTimeISO("Europe/Paris").toPlainDateTime().toString()
    .slice(5, 16);

const GARE = { nom: "Gare de Belfort", lat: 47.6329, lng: 6.8537 };
const MAIRIE = { nom: "Place d'Armes, Belfort", lat: 47.6379, lng: 6.8636 };
const trajet = (p: Partial<Repeat> = {}): Repeat => ({
  from: GARE,
  to: MAIRIE,
  days: [1, 2, 3, 4, 5],
  time: "08:00",
  arriveBy: false,
  modes: ["bus"],
  maxTransfers: 1,
  wheelchair: false,
  ...p,
});

/** Course de République à Gare, 10 min, qui part `min` minutes après minuit. */
const course = (id: string, min: number, service = "S"): GtfsTrip => ({
  id,
  ligne: "1",
  trace: "",
  seq: Int32Array.from([
    0,
    min * 60,
    min * 60,
    1,
    min * 60 + 600,
    min * 60 + 600,
  ]),
  service,
  times: new Map(),
  shape_id: "UN1",
  course: "Valdoie",
  dep: min * 60,
  end: min * 60 + 600,
});
// Tous les jours : 8 h 20, 8 h 50, 23 h 50 et 0 h 20 le lendemain.
const COURSES = [
  course("a", 500),
  course("b", 530),
  course("nuit", 1430),
  course("apres", 1460),
];
const horaire = (courses = COURSES): Timetable => ({
  stops: ["République", "Gare"].map((nom, i) => ({
    nom,
    lat: 0,
    lng: 0,
    code: `st_${i}`,
  })),
  trips: new Map(),
  blocks: [courses],
  calendar: [],
  dates: Array.from({ length: 400 }, (_, i) => ({
    service_id: "S",
    date: Temporal.PlainDate.from("2026-03-01").add({ days: i }).toString()
      .replaceAll("-", ""),
    exception_type: "1",
  })),
  active: new Map(),
});

/** Le trajet qui prend cette course : 8 min de marche, 2 min d'attente, 10 min de bus. */
function avec(c: GtfsTrip, midnight: number): Trip {
  const dep = midnight + c.dep * 1000, end = dep + 10 * MIN;
  const leg = (kind: string, a: number, b: number, more = {}) =>
    ({ kind, start: iso(a), end: iso(b), ...more }) as TripLeg;
  return {
    id: c.id,
    key: "",
    start: iso(dep - 10 * MIN),
    end: iso(end),
    walk: 480,
    bike: 0,
    disruptions: [],
    legs: [
      leg("walk", dep - 10 * MIN, dep - 2 * MIN),
      leg("bus", dep, end, { run: { id: c.id, midnight, on: 0, off: 1 } }),
    ],
  };
}

/** Serveur à l'horloge fausse : `avance` l'appelle toutes les 15 s et rend les notifications, `[heure, appareil, titre]`. */
function banc(at: string) {
  const db = openDb(":memory:");
  const b = {
    db,
    at: t(at),
    tt: horaire() as Timetable | null,
    live: [] as Live[],
    questions: [] as { at: number; q: TripQuery }[],
    retouche: (x: Trip[]) => x,
    pendant: () => {}, // ce qui arrive pendant une recherche
  };
  const cherche = (q: TripQuery, now: number): Promise<TripAnswer | null> => {
    b.questions.push({ at: now, q });
    b.pendant();
    const wanted = Date.parse(q.at), day = 24 * 60 * MIN;
    const trips = b.tt!.blocks.flat().flatMap((c) =>
      [-1, 0, 1].map((i) => {
        const d = Temporal.Instant.fromEpochMilliseconds(wanted + i * day)
          .toZonedDateTimeISO("Europe/Paris").toPlainDate();
        return avec(
          c,
          d.toZonedDateTime({ timeZone: "Europe/Paris", plainTime: "12:00" })
            .epochMilliseconds - day / 2,
        );
      })
    ).filter((x) =>
      Date.parse(x.start) >= now &&
      (q.arriveBy ? Date.parse(x.end) <= wanted : Date.parse(x.start) >= wanted)
    ).sort((x, y) =>
      q.arriveBy ? y.start.localeCompare(x.start) : x.end.localeCompare(y.end)
    );
    return Promise.resolve({
      trips: b.retouche(trips),
      paths: [],
      timetable: true,
    });
  };
  let departs = createDepartWatch(db, 0);
  let reguliers = createRepeatWatch(db, () => b.tt, cherche, () => b.at);
  let vus = 0;
  const textes: string[] = [];
  return Object.assign(b, {
    appareil(nom: string, user: number | null = 1) {
      return Number(
        db.prepare(
          "INSERT INTO push_devices (endpoint, p256dh, auth, vapid_key, user_id, created_at) VALUES (?, '', '', '', ?, '')",
        ).run(nom, user).lastInsertRowid,
      );
    },
    enregistre(p: Partial<Repeat> & { id?: number; paused?: boolean } = {}) {
      assertEquals(saveRepeat(db, 1, { ...trajet(), ...p }, b.at), undefined);
    },
    redemarre() {
      departs = createDepartWatch(db, b.at);
      reguliers = createRepeatWatch(db, () => b.tt, cherche, () => b.at);
    },
    async avance(jusqua: string) {
      const out: [string, number, string][] = [];
      for (const end = t(jusqua); b.at <= end; b.at += 15_000) {
        const reads = { since: 0, last: b.at };
        departs(b.tt, () => b.live, { urb: reads, sub: reads }, b.at);
        await reguliers();
        const rows = db.prepare(
          "SELECT id, device_id, title, body, url FROM notifications WHERE id > ? ORDER BY id",
        ).all(vus) as {
          id: number;
          device_id: number;
          title: string;
          body: string;
          url: string;
        }[];
        vus = rows.at(-1)?.id ?? vus;
        for (const n of rows) {
          const text = n.title + n.body + n.url;
          assert(!/Belfort|47\.|Maison|Travail/.test(text), text); // aucun lieu privé
          textes.push(n.body);
          out.push([paris(b.at), n.device_id, n.title]);
        }
      }
      return out;
    },
    textes,
  });
}
const compte = (b: { db: ReturnType<typeof openDb> }, table: string) =>
  (b.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

Deno.test("trajet régulier : jours choisis, jours fériés, minuit et changements d'heure", () => {
  const suite = (p: Partial<Repeat>, apres: string, n: number) => {
    let at = t(apres);
    return Array.from(
      { length: n },
      () => paris(at = nextTime(trajet(p), at)),
    );
  };
  // Le 25 décembre 2026 est un vendredi, le 1er janvier 2027 aussi ; les 24 et 31 comptent.
  assertEquals(suite({ days: [4, 5] }, "2026-12-23T12:00", 4), [
    "12-24T08:00",
    "12-31T08:00",
    "01-07T08:00",
    "01-08T08:00",
  ]);
  // Heure déjà passée : la fois suivante. Lundi de Pâques sauté.
  assertEquals(suite({ days: [1] }, "2027-03-22T08:00", 2), [
    "04-05T08:00",
    "04-12T08:00",
  ]);
  assertEquals(suite({ days: [6], time: "00:00" }, "2026-12-25T23:59", 1), [
    "12-26T00:00",
  ]);
  // 2 h 30 n'existe pas le 28 mars 2027, et existe deux fois le 25 octobre 2026 : une seule alerte, la première.
  assertEquals(suite({ days: [7], time: "02:30" }, "2027-03-27T12:00", 2), [
    "03-28T03:30",
    "04-04T02:30",
  ]);
  const octobre = nextTime(
    trajet({ days: [7], time: "02:30" }),
    t("2026-10-24T12:00"),
  );
  assertEquals(iso(octobre), "2026-10-25T00:30:00.000Z");
  assertEquals(
    paris(nextTime(trajet({ days: [7], time: "02:30" }), octobre)),
    "11-08T02:30", // le 1er novembre est férié
  );
});

Deno.test("trajet régulier : les alertes de départ, sur chaque appareil, chaque jour choisi", async () => {
  const b = banc("2026-12-23T05:00");
  b.appareil("x");
  b.appareil("y");
  b.appareil("autre compte", 2);
  b.appareil("sans compte", null);
  b.enregistre();
  const jour = (d: string) =>
    [["08:00", "Préparez-vous : départ dans 10 min"], [
      "08:10",
      "Partez maintenant",
    ]]
      .flatMap(([h, titre]) => [1, 2].map((x) => [`12-${d}T${h}`, x, titre]));
  assertEquals(await b.avance("2026-12-28T23:00"), [
    ...jour("23"),
    ...jour("24"),
    ...jour("28"),
  ] as [string, number, string][]);
  // Deux recherches par départ, quel que soit le nombre d'appareils.
  assertEquals(b.questions.map((x) => paris(x.at)), [
    "12-23T06:30",
    "12-23T07:40",
    "12-24T06:30",
    "12-24T07:40",
    "12-28T06:30",
    "12-28T07:40",
  ]);
  assertEquals(compte(b, "depart_alerts"), 0);
});

Deno.test("trajet régulier : « arriver à », même tôt ou juste après minuit", async () => {
  const b = banc("2026-12-22T12:00");
  b.appareil("x");
  b.enregistre({ arriveBy: true, time: "09:00", days: [3] });
  b.enregistre({ arriveBy: true, time: "00:05", days: [4] }); // le bus part mercredi soir
  b.enregistre({ time: "23:55", days: [2] }); // le bus part mercredi matin
  assertEquals((await b.avance("2026-12-24T12:00")).map(([h]) => h), [
    "12-23T00:00",
    "12-23T00:10",
    "12-23T08:30",
    "12-23T08:40",
    "12-23T23:30",
    "12-23T23:40",
  ]);
  assert(b.questions.every(({ q }) => q.at.endsWith(":00.000Z")));
});

Deno.test("trajet régulier : le jour du passage à l'heure d'été", async () => {
  const b = banc("2027-03-27T12:00");
  b.appareil("x");
  b.enregistre({ days: [7] });
  assertEquals((await b.avance("2027-03-28T12:00")).map(([h]) => h), [
    "03-28T08:00",
    "03-28T08:10",
  ]);
});

Deno.test("trajet régulier : redémarrages à tout moment, rien en double", async () => {
  const b = banc("2026-12-23T06:00");
  b.appareil("x");
  b.enregistre();
  const out = [];
  for (
    const h of ["06:31", "07:39", "07:41", "08:00", "08:05", "08:10", "08:30"]
  ) {
    out.push(...await b.avance(`2026-12-23T${h}`));
    b.redemarre();
  }
  out.push(...await b.avance("2026-12-23T23:00"));
  assertEquals(out.map(([h]) => h), ["12-23T08:00", "12-23T08:10"]);
});

Deno.test("trajet régulier : serveur arrêté à l'heure du calcul", async () => {
  // Revenu à temps : une seule alerte, le départ étant dans moins de 10 min.
  let b = banc("2026-12-23T06:00");
  b.appareil("x");
  b.enregistre();
  b.at = t("2026-12-23T07:58");
  assertEquals((await b.avance("2026-12-23T08:08")).length, 1); // 12 min avant
  assertEquals((await b.avance("2026-12-23T12:00")).length, 1);
  // Revenu après l'heure voulue : rien ce jour-là, même s'il reste des bus ; le lendemain, tout reprend.
  for (const h of ["08:01", "08:30", "23:00"]) {
    b = banc("2026-12-23T06:00");
    b.appareil("x");
    b.enregistre();
    b.at = t(`2026-12-23T${h}`);
    assertEquals((await b.avance("2026-12-24T12:00")).map(([h]) => h), [
      "12-24T08:00",
      "12-24T08:10",
    ]);
  }
  // Arrêté entre les deux calculs, puis revenu après le départ prévu.
  b = banc("2026-12-23T06:00");
  b.appareil("x");
  b.enregistre();
  await b.avance("2026-12-23T07:00");
  b.at = t("2026-12-23T08:11");
  assertEquals(await b.avance("2026-12-23T23:00"), []);
});

Deno.test("trajet régulier : horaires pas encore chargés, puis chargés", async () => {
  const b = banc("2026-12-23T07:30");
  b.appareil("x");
  b.enregistre();
  const tt = b.tt;
  b.tt = null;
  assertEquals(await b.avance("2026-12-23T07:50"), []);
  b.tt = tt;
  assertEquals((await b.avance("2026-12-23T12:00")).length, 2);
});

Deno.test("trajet régulier : aucun trajet ce jour-là, dit une fois ; puis un trajet revient", async () => {
  const b = banc("2026-12-24T12:00");
  b.appareil("x");
  b.enregistre({ time: "19:00", days: [4] }); // le bus de 23 h 50 est à plus de 2 h : ce n'est pas un trajet
  b.enregistre({ time: "19:00", days: [4], arriveBy: true });
  assertEquals(await b.avance("2026-12-25T12:00"), [
    ["12-24T17:30", 1, "Pas de trajet pour partir à 19:00"],
    ["12-24T17:30", 1, "Pas de trajet pour arriver à 19:00"],
  ]);
  const c = banc("2026-12-23T06:00");
  c.appareil("x");
  c.enregistre();
  c.retouche = () => [];
  assertEquals((await c.avance("2026-12-23T07:20")).length, 1);
  c.retouche = (x) => x;
  assertEquals((await c.avance("2026-12-23T12:00")).map((x) => x[2]), [
    "Préparez-vous : départ dans 10 min",
    "Partez maintenant",
  ]);
});

Deno.test("trajet régulier : demandé trop tard pour arriver à l'heure aujourd'hui, rien n'est dit", async () => {
  const b = banc("2026-12-23T08:45");
  b.appareil("x");
  b.enregistre({ arriveBy: true, time: "09:00" });
  assertEquals((await b.avance("2026-12-24T12:00")).map(([h]) => h), [
    "12-24T08:30",
    "12-24T08:40",
  ]);
});

Deno.test("trajet régulier : course supprimée avant le départ, un autre trajet est proposé, en un seul message", async () => {
  const b = banc("2026-12-23T06:00");
  b.appareil("x");
  b.appareil("y");
  b.enregistre();
  await b.avance("2026-12-23T08:03");
  b.tt = horaire(COURSES.slice(1));
  b.textes.length = 0;
  const out = await b.avance("2026-12-23T12:00");
  assertEquals(
    out.filter(([, x]) => x === 1).map(([h, , titre]) => [h, titre]),
    [
      ["12-23T08:03", "Nouveau départ à 08:40"],
      ["12-23T08:30", "Préparez-vous : départ dans 10 min"],
      ["12-23T08:40", "Partez maintenant"],
    ],
  );
  assertEquals(out.length, 6);
  assert(
    b.textes.includes(
      "Votre trajet prévu avec la ligne 1 de 08:20 n'est plus possible. Prenez la ligne 1 vers Valdoie à 08:50, arrêt République. Arrivée vers 09:00.",
    ),
  );
});

Deno.test("trajet régulier : bus en avance, raté ; « arriver à » n'est plus tenable, on dit la nouvelle arrivée", async () => {
  const b = banc("2026-12-23T03:00");
  b.appareil("x");
  b.enregistre({ arriveBy: true, time: "08:35" });
  await b.avance("2026-12-23T08:09");
  // Prévu à 8 h 15 au lieu de 8 h 20, à 8 min de marche : trop tard, une fois ce saut confirmé.
  b.live = [{
    id: "a",
    midnight: t("2026-12-23T00:00"),
    pupitre: "7",
    etas: [["st_0", t("2026-12-23T08:15")], ["st_1", t("2026-12-23T08:25")]],
  }];
  b.retouche = (x) => x.filter((y) => y.id !== "a");
  const out = await b.avance("2026-12-23T12:00");
  assertEquals(out.map((x) => x[2]), [
    "Nouveau départ à 08:40",
    "Préparez-vous : départ dans 10 min",
    "Partez maintenant",
  ]);
  assert(b.textes.some((x) => x.endsWith("Arrivée vers 09:00.")));
});

Deno.test("trajet régulier : « arriver à », bus en retard avant le calcul définitif : l'alerte part et le dit", async () => {
  const b = banc("2026-12-23T03:00");
  b.appareil("x");
  b.enregistre({ arriveBy: true, time: "08:35" });
  assertEquals(await b.avance("2026-12-23T07:30"), []);
  // Le bus de 8 h 20 arrivera à 8 h 40 au lieu de 8 h 30.
  b.retouche = (x) =>
    b.questions.at(-1)!.q.arriveBy ? x.filter((y) => y.id !== "a") : x.map((
      y,
    ) => (y.id === "a" ? { ...y, end: iso(Date.parse(y.end) + 10 * MIN) } : y));
  const out = await b.avance("2026-12-23T12:00");
  assertEquals(out.map((x) => x[2]), [
    "Préparez-vous : départ dans 10 min",
    "Partez maintenant",
  ]);
  assert(
    b.textes.every((x) => x.includes("Vous risquez d'arriver après 08:35.")),
    b.textes.join("\n"),
  );
});

Deno.test("trajet régulier : déjà en retard, le premier arrivé est pris, même s'il n'est pas en tête", async () => {
  const b = banc("2026-12-23T03:00");
  b.appareil("x");
  b.enregistre({ arriveBy: true, time: "08:35" });
  await b.avance("2026-12-23T08:09");
  b.tt = horaire([COURSES[1], course("c", 545)]);
  b.retouche = (x) => x.toReversed(); // la course de 9 h 05 d'abord, puis celle de 8 h 50
  const out = await b.avance("2026-12-23T12:00");
  assertEquals(out[0][2], "Nouveau départ à 08:40");
});

Deno.test("trajet régulier : compromis sans autre trajet, peu de recherches ; plus aucune une fois parti", async () => {
  const b = banc("2026-12-23T06:00");
  b.appareil("x");
  b.enregistre();
  await b.avance("2026-12-23T08:03");
  b.questions.length = 0;
  b.retouche = () => [];
  b.tt = horaire(COURSES.slice(1));
  assertEquals((await b.avance("2026-12-23T12:00")).length, 1);
  assert(b.questions.length <= 4, String(b.questions.length));

  const c = banc("2026-12-23T06:00");
  c.appareil("x");
  c.enregistre();
  await c.avance("2026-12-23T08:12");
  c.questions.length = 0;
  c.tt = horaire(COURSES.slice(1));
  await c.avance("2026-12-23T12:00");
  assertEquals(c.questions, []);
});

Deno.test("trajet régulier : pause, suppression et déconnexion arrêtent tout, tout de suite", async () => {
  const actions: [string, (b: ReturnType<typeof banc>) => void][] = [
    ["pause", (b) => b.enregistre({ id: 1, paused: true })],
    ["suppression", (b) => removeRepeat(b.db, 1, 1)],
    ["déconnexion", (b) => detachDevice(b.db, { endpoint: "x" })],
  ];
  for (const [nom, action] of actions) {
    for (const h of ["06:00", "07:00", "07:45", "08:05"]) {
      const b = banc("2026-12-23T05:59");
      b.appareil("x");
      b.enregistre();
      await b.avance(`2026-12-23T${h}`);
      action(b);
      assertEquals(compte(b, "depart_alerts"), 0, nom);
      assertEquals(compte(b, "notifications"), 0, nom); // même en file, elles ne partent plus
      assertEquals(await b.avance("2026-12-24T12:00"), [], `${nom} à ${h}`);
    }
  }
});

Deno.test("trajet régulier : reprise le jour même, sans refaire un départ déjà fait", async () => {
  const b = banc("2026-12-23T06:00");
  b.appareil("x");
  b.enregistre();
  await b.avance("2026-12-23T07:45");
  b.enregistre({ id: 1, paused: true });
  assertEquals(listRepeats(b.db, 1)[0].paused, true);
  await b.avance("2026-12-23T07:50");
  b.enregistre({ id: 1 });
  assertEquals((await b.avance("2026-12-23T08:20")).length, 2);
  const c = banc("2026-12-23T03:00");
  c.appareil("x");
  c.enregistre({ arriveBy: true, time: "09:30" });
  await c.avance("2026-12-23T08:45");
  c.enregistre({ arriveBy: true, time: "09:30", id: 1, paused: true });
  c.enregistre({ arriveBy: true, time: "09:30", id: 1 });
  assertEquals(await c.avance("2026-12-23T23:00"), []);
});

Deno.test("trajet régulier : annulé aujourd'hui sur un appareil, reçu par celui qui se connecte ensuite", async () => {
  const b = banc("2026-12-23T06:00");
  const x = b.appareil("x");
  b.enregistre();
  await b.avance("2026-12-23T07:45");
  const [{ id, repeat }] = listDeparts(b.db, x, b.tt);
  assertEquals(repeat, true);
  removeDepart(b.db, x, id);
  const y = b.appareil("y");
  assertEquals((await b.avance("2026-12-23T12:00")).map((n) => n[1]), [y, y]);
  assertEquals((await b.avance("2026-12-24T12:00")).length, 4);
});

Deno.test("trajet régulier : jamais deux alertes pour le même départ sur un appareil", async () => {
  const b = banc("2026-12-23T07:30");
  const x = b.appareil("x");
  const midnight = t("2026-12-23T00:00");
  const plan = planOf(b.tt!, {
    trip: "abc",
    start: iso(t("2026-12-23T08:10")),
    lead: 8 * MIN,
    follows: true,
    buses: [{ id: "a", midnight, on: 0, off: 1, gap: 0 }],
  }, b.at)!;
  addDepart(b.db, x, plan, b.at, b.tt); // demandée à la main
  b.enregistre();
  b.enregistre({ time: "07:50" }); // même bus
  assertEquals((await b.avance("2026-12-23T12:00")).length, 2);
});

Deno.test("trajet régulier : sans appareil, aucune recherche", async () => {
  const b = banc("2026-12-23T06:00");
  b.enregistre();
  await b.avance("2026-12-23T07:50");
  assertEquals(b.questions, []);
  b.appareil("x");
  assertEquals((await b.avance("2026-12-24T07:00")).length, 2);
});

Deno.test("trajet régulier : suit l'adresse de Maison, et dit quand elle manque", async () => {
  const b = banc("2026-12-23T06:00");
  b.appareil("x");
  setPlace(b.db, 1, { kind: "maison", ...GARE });
  b.enregistre({ from: "maison" });
  await b.avance("2026-12-23T07:45");
  assertEquals(b.questions.at(-1)!.q.from, { lat: GARE.lat, lng: GARE.lng });
  const ailleurs = { nom: "Ailleurs", lat: 47.6, lng: 6.9 };
  setPlace(b.db, 1, { kind: "maison", ...ailleurs });
  placeChanged(b.db, 1, "maison", b.at);
  assertEquals((await b.avance("2026-12-23T12:00")).length, 2); // recalculé, une seule série d'alertes
  assertEquals(b.questions.at(-1)!.q.from, { lat: 47.6, lng: 6.9 });

  removePlace(b.db, 1, "maison");
  placeChanged(b.db, 1, "maison", b.at);
  assertEquals(await b.avance("2026-12-30T12:00"), [
    ["12-24T06:30", 1, "Trajet régulier à modifier"], // pas chaque jour
  ]);
  setPlace(b.db, 1, { kind: "maison", ...GARE });
  placeChanged(b.db, 1, "maison", b.at);
  assertEquals((await b.avance("2026-12-31T12:00")).length, 2);
});

Deno.test("trajet régulier : modifié ou supprimé pendant sa recherche, elle ne compte pas", async () => {
  const b = banc("2026-12-23T07:41");
  b.appareil("x");
  b.enregistre();
  b.pendant = () => {
    b.pendant = () => {};
    removeRepeat(b.db, 1, 1);
  };
  assertEquals(await b.avance("2026-12-23T12:00"), []);
  assertEquals([b.questions.length, compte(b, "depart_alerts")], [1, 0]);
  const c = banc("2026-12-23T07:41");
  c.appareil("x");
  c.enregistre();
  c.pendant = () => {
    c.pendant = () => {};
    c.enregistre({ id: 1, time: "08:30" });
  };
  assertEquals((await c.avance("2026-12-23T12:00")).map(([h]) => h), [
    "12-23T08:30",
    "12-23T08:40",
  ]);
});

Deno.test("trajet régulier : déconnecté pendant la première recherche, aucune alerte", async () => {
  const b = banc("2026-12-23T07:41");
  b.appareil("x");
  b.enregistre();
  b.pendant = () => detachDevice(b.db, { endpoint: "x" });
  assertEquals(await b.avance("2026-12-23T12:00"), []);
  assertEquals([b.questions.length, compte(b, "depart_alerts")], [1, 0]);
});

Deno.test("trajet régulier : annulé, déconnecté ou parti pendant la recherche d'un autre trajet, rien ne recommence", async () => {
  const actions: [string, (b: ReturnType<typeof banc>) => void][] = [
    ["annulé", (b) => removeDepart(b.db, 1, listDeparts(b.db, 1, b.tt)[0].id)],
    ["déconnecté", (b) => detachDevice(b.db, { endpoint: "x" })],
    [
      "parti",
      (b) =>
        b.db.exec(
          "UPDATE depart_alerts SET state = json_set(state, '$.left', 1)",
        ),
    ],
  ];
  for (const [nom, action] of actions) {
    const b = banc("2026-12-23T07:30");
    b.appareil("x");
    b.enregistre();
    await b.avance("2026-12-23T08:09");
    // Raté sans que la course disparaisse : l'alerte reste active.
    b.db.exec(
      "UPDATE depart_alerts SET state = json_set(state, '$.warned', json('true'))",
    );
    b.retouche = (x) => x.filter((y) => y.id !== "a");
    let fois = 0;
    b.pendant = () => {
      if (!fois++) action(b);
    };
    const titres = (await b.avance("2026-12-23T12:00")).map((x) => x[2]);
    assertEquals(fois, 1, nom);
    assert(
      !titres.some((x) => /Nouveau|Préparez/.test(x)),
      `${nom} : ${titres}`,
    );
    assertEquals(compte(b, "depart_alerts"), 0, nom);
  }
});

Deno.test("trajet régulier : lieu supprimé pendant la recherche, puis remis à temps, l'alerte part le jour même", async () => {
  const b = banc("2026-12-23T06:00");
  b.appareil("x");
  setPlace(b.db, 1, { kind: "maison", ...GARE });
  b.enregistre({ from: "maison" });
  b.pendant = () => {
    b.pendant = () => {};
    removePlace(b.db, 1, "maison");
    placeChanged(b.db, 1, "maison", b.at);
  };
  assertEquals((await b.avance("2026-12-23T06:35")).map((x) => x[2]), [
    "Trajet régulier à modifier",
  ]);
  setPlace(b.db, 1, { kind: "maison", ...MAIRIE });
  placeChanged(b.db, 1, "maison", b.at);
  assertEquals((await b.avance("2026-12-23T12:00")).map(([h]) => h), [
    "12-23T08:00",
    "12-23T08:10",
  ]);
});

Deno.test("trajet régulier : base en panne pendant la recherche, ni arrêt du serveur ni alerte en double", async () => {
  const b = banc("2026-12-23T07:41");
  b.appareil("x");
  b.enregistre();
  b.pendant = () =>
    b.db.exec(
      "CREATE TRIGGER IF NOT EXISTS panne BEFORE UPDATE ON repeats BEGIN SELECT RAISE(ABORT, 'disque plein'); END",
    );
  const journal = console.error, dit: string[] = [];
  console.error = (...x) => void dit.push(x.join(" "));
  try {
    assertEquals(await b.avance("2026-12-23T07:45"), []);
  } finally {
    console.error = journal;
  }
  assert(dit.length > 0 && dit.every((x) => !/disque|Belfort|47\./.test(x)));
  assertEquals(compte(b, "depart_alerts"), 0); // l'alerte sans son état est annulée
  b.pendant = () => {};
  b.db.exec("DROP TRIGGER panne");
  assertEquals((await b.avance("2026-12-23T12:00")).length, 2);
});

Deno.test("trajet régulier : déconnecté puis reconnecté pendant une autre recherche, l'alerte revient", async () => {
  const b = banc("2026-12-23T07:30");
  const x = b.appareil("x"), y = b.appareil("y");
  b.enregistre();
  b.enregistre({ time: "09:15" }); // cherché à 7 h 45
  await b.avance("2026-12-23T07:44");
  removeDepart(b.db, y, listDeparts(b.db, y, b.tt)[0].id); // annulée, elle ne revient pas
  b.pendant = () => {
    b.pendant = () => {};
    detachDevice(b.db, { endpoint: "x" });
    b.db.exec("UPDATE push_devices SET user_id = 1 WHERE endpoint = 'x'");
  };
  const out = await b.avance("2026-12-23T08:20");
  const departs = out.filter((o) => /Préparez|Partez/.test(o[2]));
  assertEquals(departs.map(([h, d]) => [h, d]), [
    ["12-23T08:00", x],
    ["12-23T08:10", x],
  ]);
});

Deno.test("trajet régulier : une correspondance serrée est évitée à peu de frais ; accès incertain annoncé", async () => {
  const b = banc("2026-12-23T07:00");
  b.appareil("x");
  b.enregistre({ wheelchair: true });
  const serre = (x: Trip, tight: boolean, end: number): Trip => ({
    ...x,
    end: iso(end),
    legs: x.legs.map((l) =>
      l.kind === "bus" ? { ...l, tight, unsure: ["on"] } : l
    ),
  });
  b.retouche = ([x, y]) => [
    serre(x, true, t("2026-12-23T08:55")),
    serre(y, false, t("2026-12-23T09:00")),
  ];
  assertEquals((await b.avance("2026-12-23T12:00")).map(([h]) => h), [
    "12-23T08:30",
    "12-23T08:40",
  ]);
  assert(b.textes.every((x) => x.endsWith("Accès en fauteuil non garanti.")));

  // 6 min de marche de plus : la correspondance serrée reste.
  const c = banc("2026-12-23T07:00");
  c.appareil("x");
  c.enregistre();
  c.retouche = ([x, y]) => [
    serre(x, true, t("2026-12-23T08:55")),
    { ...serre(y, false, t("2026-12-23T09:00")), walk: x.walk + 360 },
  ];
  assertEquals((await c.avance("2026-12-23T12:00")).map(([h]) => h), [
    "12-23T08:00",
    "12-23T08:10",
  ]);
});

Deno.test("trajet régulier : saisies refusées, 10 par compte", () => {
  const { db } = banc("2026-12-23T07:00");
  const loin = { ...GARE, lat: 48.85, lng: 2.35 };
  for (
    const bad of [
      { from: loin },
      { from: "ecole" },
      { from: null },
      { from: { ...GARE, nom: " " } },
      { from: { ...GARE, nom: "x".repeat(201) } },
      { from: { nom: "x", lat: "47.6", lng: 6.8 } },
      { to: GARE },
      { from: "maison", to: "maison" },
      { days: [] },
      { days: [0] },
      { days: [8] },
      { days: ["1"] },
      { days: 1 },
      { time: "24:00" },
      { time: "8:00" },
      { time: 8 },
      { arriveBy: 1 },
      { modes: [] },
      { modes: ["avion"] },
      { modes: ["velo"], wheelchair: true },
      { maxTransfers: 5 },
      { maxTransfers: 1.5 },
      { wheelchair: "non" },
      { paused: "oui" },
    ]
  ) {
    assertEquals(
      saveRepeat(db, 1, { ...trajet(), ...bad }),
      400,
      JSON.stringify(bad),
    );
  }
  for (const bad of [undefined, null, "x", 3, []]) {
    assertEquals(saveRepeat(db, 1, bad), 400);
  }
  // Doublons et champs en trop : jetés.
  saveRepeat(db, 1, {
    ...trajet(),
    days: [5, 1, 1],
    modes: ["pied", "bus", "bus"],
    x: 1,
  });
  assertEquals(listRepeats(db, 1), [
    {
      ...trajet({ days: [1, 5], modes: ["bus", "pied"] }),
      id: 1,
      paused: false,
    },
  ]);
  for (let i = 0; i < 9; i++) {
    assertEquals(saveRepeat(db, 1, trajet()), undefined);
  }
  assertEquals(saveRepeat(db, 1, trajet()), 429);
  assertEquals(saveRepeat(db, 1, { ...trajet(), id: 1 }), undefined);
  assertEquals(saveRepeat(db, 2, trajet()), undefined);
});

Deno.test("trajet régulier : chacun les siens, et refusé si la page est restée sur un autre compte", async () => {
  const db = openDb(":memory:");
  const alice = (await register(db, "alice", "motdepasse1"))!;
  const basile = (await register(db, "basile", "motdepasse2"))!;
  setPlace(db, alice.id, { kind: "maison", ...GARE });
  saveRepeat(db, alice.id, trajet({ from: "maison" }));
  const avant = listRepeats(db, alice.id);
  assertEquals(listRepeats(db, basile.id), []);
  assertEquals(
    saveRepeat(db, basile.id, { ...trajet(), id: avant[0].id }),
    404,
  );
  removeRepeat(db, basile.id, avant[0].id);
  placeChanged(db, basile.id, "maison");
  assertEquals(listRepeats(db, alice.id), avant);
  assertEquals(listPlaces(db, basile.id).maison, null);
  assert(!isFor(basile, { username: "alice", ...trajet() }));
  assert(!isFor(basile, trajet()));
});

Deno.test("trajet régulier : station de vélos vide, le même bus est proposé depuis une autre station", async () => {
  const b = banc("2026-12-23T07:30");
  b.appareil("x");
  b.db.exec(
    "INSERT INTO bike_stations (code, nom, lat, lng) VALUES ('A', 'Madrid', 0, 0), ('B', 'Kennedy', 0, 0)",
  );
  const depuis = (code: string) => (x: Trip[]) =>
    x.map((y) => ({
      ...y,
      legs: [
        { ...y.legs[0], kind: "bike", from: { code, nom: "" } } as TripLeg,
        ...y.legs.slice(1),
      ],
    }));
  b.retouche = depuis("A");
  b.enregistre();
  await b.avance("2026-12-23T07:58");
  const at = iso(t("2026-12-23T07:58"));
  b.db.prepare("INSERT INTO bike_status VALUES ('A', ?, ?, 0, 10)").run(at, at);
  // Tant que la recherche rend la même station, rien de nouveau, même avec un autre bus.
  b.retouche = (x) => depuis("A")(x).filter((y) => y.id !== "a");
  assertEquals(
    (await b.avance("2026-12-23T08:03")).map((x) => x[2]).toSorted(),
    ["Plus de vélo à Madrid", "Préparez-vous : départ dans 10 min"],
  );
  b.retouche = depuis("B");
  const titres = (await b.avance("2026-12-23T08:12")).map((x) => x[2]);
  // En un seul message : l'alerte remplacée emporte le sien.
  assertEquals(titres.filter((x) => /vélo|Nouveau/.test(x)), [
    "Nouveau départ à 08:10",
  ]);
  const { body, url } = b.db.prepare(
    "SELECT body, url FROM notifications WHERE key LIKE '%change'",
  ).get() as { body: string; url: string };
  assertEquals(
    body,
    "Plus de vélo à Madrid. Prenez un vélo à Kennedy, puis la ligne 1 vers Valdoie à 08:20, arrêt République. Arrivée vers 08:30.",
  );
  assertEquals(url, "#/carte/velo/B");
});
