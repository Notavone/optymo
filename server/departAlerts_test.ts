import { assert, assertEquals } from "@std/assert";
import { departOf, type DepartRequest, sameDepart } from "../shared/depart.ts";
import type { Trip, TripLeg } from "../shared/trips.ts";
import { type Db, openDb } from "./db.ts";
import {
  addDepart,
  createDepartWatch,
  listDeparts,
  planOf,
  removeDepart,
} from "./departAlerts.ts";
import type { Live } from "./journeys.ts";
import { removeDevice } from "./notifications.ts";
import type { GtfsTrip, Timetable } from "./timetable.ts";

const MIN = 60_000;
const MINUIT = Date.parse("2026-12-24T00:00:00+01:00");
/** Heure (ms) du 24 décembre à Paris : `h(8, 20)`. */
const h = (heures: number, min = 0) => MINUIT + (heures * 60 + min) * MIN;
const iso = (t: number) => new Date(t).toISOString();

const NOMS = ["Mairie", "République", "Gare", "Hôpital"];
/** Course : [rang de l'arrêt, minute de passage après minuit]. */
const course = (
  id: string,
  ligne: string,
  passages: [number, number][],
): GtfsTrip => ({
  id,
  ligne,
  trace: "",
  seq: Int32Array.from(passages.flatMap(([s, m]) => [s, m * 60, m * 60])),
  service: "S",
  times: new Map(),
  shape_id: "UN1",
  course: "Valdoie",
  dep: passages[0][1] * 60,
  end: passages.at(-1)![1] * 60,
});
// Ligne 1 : République à 8 h 20, Gare à 8 h 30. Ligne 3 : Gare à 8 h 36.
const horaire = (...autres: GtfsTrip[]): Timetable => ({
  stops: NOMS.map((nom, i) => ({ nom, lat: 0, lng: 0, code: `st_${i}` })),
  trips: new Map(),
  blocks: [[
    course("a", "1", [[0, 490], [1, 500], [2, 510]]),
    course("b", "3", [[2, 516], [3, 530]]),
    ...autres,
  ]],
  calendar: [],
  dates: [{ service_id: "S", date: "20261224", exception_type: "1" }],
  active: new Map(),
});

const PREMIER = { id: "a", midnight: MINUIT, on: 1, off: 2, gap: 0 };
const SECOND = { id: "b", midnight: MINUIT, on: 0, off: 1, gap: 2 * MIN };
/** À pied en 8 min vers la ligne 1 de 8 h 20 : partir à 8 h 10. */
const demande = (p: Partial<DepartRequest> = {}): DepartRequest => ({
  trip: "k3x9",
  start: iso(h(8, 10)),
  lead: 8 * MIN,
  follows: true,
  seen: iso(h(8, 20)),
  buses: [PREMIER],
  ...p,
});
/** Bus suivis : minutes de retard à chaque arrêt de la ligne 1 (null : déjà passé), puis de la ligne 3. */
const direct = (
  un?: (number | null)[],
  trois?: (number | null)[],
): Live[] =>
  ([["a", un, [490, 500, 510], 0], ["b", trois, [516, 530], 2]] as const)
    .flatMap(([id, retards, prevus, arret]) =>
      retards
        ? [{
          id,
          midnight: MINUIT,
          pupitre: "7",
          etas: retards.flatMap((r, i): Live["etas"] =>
            r === null ? [] : [[`st_${arret + i}`, h(0, prevus[i] + r)]]
          ),
        }]
        : []
    );

/** Fausse horloge : `avance` appelle le serveur toutes les 15 s et rend les titres des notifications ajoutées. */
function banc(db: Db = openDb(":memory:"), tt: Timetable | null = horaire()) {
  let veille = createDepartWatch(db, 0);
  let vus = 0;
  const b = {
    db,
    tt,
    live: [] as Live[],
    panneDepuis: null as number | null,
    at: h(7, 30),
    appareil(nom = "x") {
      return Number(
        db.prepare(
          "INSERT INTO push_devices (endpoint, p256dh, auth, vapid_key, created_at) VALUES (?, '', '', '', '')",
        ).run(nom).lastInsertRowid,
      );
    },
    active(appareil: number, d = demande()) {
      const plan = planOf(b.tt ?? horaire(), d, b.at, db);
      assert(plan);
      assert(addDepart(db, appareil, plan, b.at, b.tt, d.seen));
    },
    redemarre() {
      veille = createDepartWatch(db, b.at);
    },
    nouvelles() {
      const rows = db.prepare(
        "SELECT id, title, body, url, created_at, expires_at FROM notifications WHERE id > ? ORDER BY id",
      ).all(vus) as {
        id: number;
        title: string;
        body: string;
        url: string;
        created_at: string;
        expires_at: string;
      }[];
      vus = rows.at(-1)?.id ?? vus;
      return rows;
    },
    /** [minute après minuit, titre] de chaque notification jusqu'à `t`. */
    avance(t: number) {
      const out: [string, string][] = [];
      for (; b.at <= t; b.at += 15_000) {
        const last = b.panneDepuis ?? b.at;
        const reads = { since: 0, last };
        veille(b.tt, () => b.live, { urb: reads, sub: reads }, b.at);
        for (const n of b.nouvelles()) {
          textes.push(n.body);
          assert(Date.parse(n.expires_at) > b.at);
          out.push([
            new Date(b.at).toLocaleTimeString("fr-FR", {
              timeZone: "Europe/Paris",
            }),
            n.title,
          ]);
        }
      }
      return out;
    },
  };
  const textes: string[] = [];
  return { ...b, textes, set: (p: Partial<typeof b>) => Object.assign(b, p) };
}
const compte = (db: Db, table: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

Deno.test("départ : préparez-vous 10 min avant, puis partez, à l'heure du bus suivi", () => {
  const b = banc();
  b.active(b.appareil());
  b.set({ live: direct([0, 0, 0]) });
  assertEquals(b.avance(h(8, 21)), [
    ["08:00:00", "Préparez-vous : départ dans 10 min"],
    ["08:10:00", "Partez maintenant"],
  ]);
  assertEquals(
    b.textes[1],
    "Ligne 1 vers Valdoie à 08:20, arrêt République, à 8 min de chemin. Heure prévue en direct.",
  );
  // Une fois le bus parti, il ne reste rien du trajet.
  b.set({ live: direct([null, null, 0]) });
  assertEquals(b.avance(h(8, 45)), []);
  assertEquals(compte(b.db, "depart_alerts"), 0);
  assertEquals(compte(b.db, "notifications"), 0);
});

Deno.test("départ : moins de 10 min avant, seulement « Partez maintenant »", () => {
  const b = banc();
  b.set({ at: h(8, 3) });
  b.active(b.appareil());
  assertEquals(b.avance(h(8, 15)), [["08:10:00", "Partez maintenant"]]);
});

Deno.test("départ : un bus en retard retarde le départ, et s'il rattrape on part plus tôt", () => {
  const b = banc();
  b.active(b.appareil());
  b.set({ live: direct([6, 6, 6]) });
  // 45 s avant 8 h 6 : une part du retard, 1 min pour 10 min de chemin, peut être rattrapée.
  assertEquals(b.avance(h(8, 10)), [[
    "08:05:15",
    "Préparez-vous : départ dans 10 min",
  ]]);
  b.set({ live: direct([2, 2, 2]) });
  // À 8 h 11 min 15, plus 1 min : 4 min rattrapées d'un coup restent à confirmer.
  assertEquals(b.avance(h(8, 13)), [["08:12:15", "Partez maintenant"]]);
});

Deno.test("départ : une prévision qui saute le temps de deux relevés n'est pas crue", () => {
  const b = banc();
  b.active(b.appareil());
  b.set({ live: direct([0, 0, 0]) });
  b.avance(h(8, 1));
  b.set({ live: direct([39, 39, 39]) });
  assertEquals(b.avance(h(8, 2)), []);
  b.set({ live: direct([0, 0, 0]) });
  b.avance(h(8, 5));
  b.set({ live: direct([null, null, 0]) }); // « passé » 15 min trop tôt
  assertEquals(b.avance(h(8, 6)), []);
  // Un saut qui dure retient l'ancienne heure 2 min : passé 1 min, mieux vaut partir trop tôt.
  b.set({ live: direct([0, 0, 0]) });
  b.avance(h(8, 9));
  b.set({ live: direct([39, 39, 39]) });
  assertEquals(b.avance(h(8, 12)), [
    ["08:11:00", "Partez maintenant"],
    ["08:11:15", "Ligne 1 : 08:59 au lieu de 08:20"],
  ]);
});

Deno.test("départ : retard ajouté de 5 min annoncé une fois, pas moins", () => {
  const b = banc();
  b.active(b.appareil());
  b.set({ live: direct([0, 0, 0]) });
  b.avance(h(8, 1));
  b.set({ live: direct([4, 4, 4]) });
  assertEquals(b.avance(h(8, 3)), []);
  b.set({ live: direct([6, 6, 6]) });
  assertEquals(b.avance(h(8, 16)), [
    ["08:03:15", "Ligne 1 : 08:26 au lieu de 08:20"],
    ["08:15:15", "Partez maintenant"],
  ]);
  b.set({ live: direct([12, 12, 12]) });
  assertEquals(b.avance(h(8, 20)), [[
    "08:18:15", // d'un coup : on attend 2 min que cela se confirme
    "Ligne 1 : 08:32 au lieu de 08:26",
  ]]);
});

Deno.test("départ : le bus rattrape son retard après le départ, il risque d'être raté", () => {
  const b = banc();
  b.active(b.appareil());
  b.set({ live: direct([6, 6, 6]) });
  b.avance(h(8, 16)); // parti à 8 h 15 : à l'arrêt à 8 h 23
  b.set({ live: direct([null, 2, 2]) });
  assertEquals(b.avance(h(8, 19)), [[
    "08:18:15",
    "Vous risquez de rater votre bus",
  ]]);
});

Deno.test("départ : correspondance ratée, dite une fois ; sans direct, rien n'est affirmé", () => {
  const b = banc();
  b.active(b.appareil(), demande({ buses: [PREMIER, SECOND] }));
  b.set({ live: direct([4, 4, 4]) }); // Gare 8 h 34, 2 min à pied, départ 8 h 36
  assertEquals(b.avance(h(8, 15)).map(([, t]) => t), [
    "Préparez-vous : départ dans 10 min",
    "Partez maintenant",
  ]);
  b.set({ live: direct([null, null, 7]) });
  assertEquals(b.avance(h(8, 25)), [[
    "08:17:15",
    "Vous risquez de rater votre bus", // passé avant d'y être : c'est le premier bus qui manque
  ]]);

  const c = banc();
  c.active(c.appareil(), demande({ buses: [PREMIER, SECOND] }));
  c.set({ live: direct([0, 0, 0]) });
  c.avance(h(8, 20));
  c.set({ live: direct([null, null, 8]) });
  assertEquals(c.avance(h(8, 30)), [[
    "08:22:15",
    "Vous risquez de rater votre correspondance",
  ]]);
  // La ligne 3 a du retard elle aussi : la correspondance tient.
  const d = banc();
  d.active(d.appareil(), demande({ buses: [PREMIER, SECOND] }));
  d.set({ live: direct([0, 0, 0]) });
  d.avance(h(8, 20));
  d.set({ live: direct([null, null, 8], [6, 6]) });
  assertEquals(d.avance(h(8, 30)), []);
});

Deno.test("départ : bus jamais vu en direct, l'horaire et rien d'autre", () => {
  const b = banc();
  b.active(b.appareil(), demande({ buses: [PREMIER, SECOND] }));
  assertEquals(b.avance(h(9)).map(([, t]) => t), [
    "Préparez-vous : départ dans 10 min",
    "Partez maintenant",
  ]);
  assert(b.textes.every((t) => t.includes("nous ne voyons pas ce bus")));
});

Deno.test("départ : relevés en panne, retour à l'horaire et on le dit", () => {
  const b = banc();
  b.active(b.appareil());
  b.set({ live: direct([9, 9, 9]), panneDepuis: h(7, 55) });
  assertEquals(b.avance(h(8, 12)).map(([t]) => t), ["08:00:00", "08:10:00"]);
  assert(b.textes.every((t) => t.includes("est en panne")));
});

Deno.test("départ : bus perdu de vue un moment, sa dernière prévision tient", () => {
  const b = banc();
  b.active(b.appareil());
  b.set({ live: direct([6, 6, 6]) });
  b.avance(h(8, 12));
  b.set({ live: [] });
  assertEquals(b.avance(h(8, 16)), [["08:15:15", "Partez maintenant"]]);
});

Deno.test("départ : un redémarrage ne répète rien, et n'envoie pas ce qui est périmé", () => {
  const b = banc();
  b.active(b.appareil());
  b.avance(h(8, 1));
  b.redemarre();
  assertEquals(b.avance(h(8, 11)), [["08:10:00", "Partez maintenant"]]);
  b.redemarre();
  assertEquals(b.avance(h(8, 15)), []);

  // Arrêté de 7 h 50 à 9 h : le bus est loin.
  const c = banc();
  c.active(c.appareil());
  c.set({ at: h(9) });
  assertEquals(c.avance(h(9, 10)), []);
  assertEquals(compte(c.db, "depart_alerts"), 0);
});

Deno.test("départ : après un démarrage, on attend la première lecture des bus", () => {
  const db = openDb(":memory:");
  const veille = createDepartWatch(db, h(8, 10));
  const b = banc(db);
  b.active(b.appareil());
  const jamais = { since: 0, last: 0 };
  const passe = (t: number) =>
    veille(b.tt, () => [], { urb: jamais, sub: jamais }, t);
  passe(h(8, 11));
  assertEquals(compte(db, "notifications"), 0);
  passe(h(8, 13));
  assertEquals(compte(db, "notifications"), 1);
});

Deno.test("départ : annuler ou oublier l'appareil efface tout", () => {
  const b = banc();
  const x = b.appareil("x"), y = b.appareil("y");
  b.active(x);
  b.active(x); // deux clics : une seule alerte
  b.active(y);
  assertEquals(listDeparts(b.db, x, b.tt).length, 1);
  b.avance(h(8, 1));
  const [{ id, repeat }] = listDeparts(b.db, x, b.tt);
  assertEquals(repeat, false); // le site ne liste que celles posées à la main
  removeDepart(b.db, y, id); // celle d'un autre appareil
  removeDepart(b.db, x, "1 OR 1");
  assertEquals(listDeparts(b.db, x, b.tt).length, 1);
  removeDepart(b.db, x, id);
  assertEquals(listDeparts(b.db, x, b.tt), []);
  assertEquals(listDeparts(b.db, y, b.tt).length, 1);
  assertEquals(compte(b.db, "notifications"), 1);
  removeDevice(b.db, { endpoint: "y" });
  assertEquals(compte(b.db, "depart_alerts"), 0);
  assertEquals(compte(b.db, "notifications"), 0);
  assertEquals(b.avance(h(8, 30)), []);
});

Deno.test("départ : 10 alertes par appareil, pas plus", () => {
  const db = openDb(":memory:"), b = banc(db), x = b.appareil();
  const ajoute = (i: number) =>
    addDepart(
      db,
      x,
      planOf(
        horaire(),
        demande({ trip: `t${i}`, follows: false, buses: [] }),
        b.at,
      )!,
      b.at,
    );
  assertEquals(
    Array.from({ length: 11 }, (_, i) => ajoute(i) !== null),
    [...Array(10).fill(true), false],
  );
});

Deno.test("départ : course d'après minuit, au jour de service de la veille", () => {
  const nuit = course("n", "1", [[1, 24 * 60 + 5], [2, 24 * 60 + 15]]);
  const tt = horaire(nuit), b = banc(undefined, tt);
  b.set({ at: h(23, 30) });
  const plan = planOf(
    tt,
    demande({
      start: iso(h(23, 55)),
      buses: [{ ...PREMIER, id: "n", on: 0, off: 1 }],
    }),
    h(23, 30),
  );
  assert(plan);
  addDepart(b.db, b.appareil(), plan, h(23, 30));
  assertEquals(b.avance(h(24, 10)), [
    ["23:45:00", "Préparez-vous : départ dans 10 min"],
    ["23:55:00", "Partez maintenant"],
  ]);
  assert(b.textes[1].includes("à 00:05"));
});

Deno.test("départ : horaire relu dans la nuit, course renumérotée, décalée ou supprimée", () => {
  const relu = (...courses: GtfsTrip[]) => {
    const b = banc();
    b.active(b.appareil());
    b.set({ tt: { ...horaire(), blocks: [courses] } });
    return b.avance(h(8, 30));
  };
  const autre = (min: number) =>
    course("z9", "1", [[0, min - 10], [1, min], [2, min + 10]]);
  assertEquals(relu(autre(500)).map(([t]) => t), ["08:00:00", "08:10:00"]);
  assertEquals(relu(autre(505)).map(([t]) => t), ["08:05:00", "08:15:00"]);
  assertEquals(relu(autre(560)), [["08:00:00", "Votre trajet a changé"]]);
});

Deno.test("départ : sans bus ou à vélo d'abord, à l'heure prévue", () => {
  const b = banc();
  b.active(b.appareil("x"), demande({ follows: false, lead: 0, buses: [] }));
  b.active(b.appareil("y"), demande({ follows: false }));
  b.set({ live: direct([3, 3, 3]) });
  assertEquals(b.avance(h(8, 14)).map(([t]) => t), [
    "08:00:00",
    "08:00:00",
    "08:10:00",
    "08:10:00",
  ]);
  b.set({ live: [] });
  b.avance(h(8, 50));
  assertEquals(compte(b.db, "depart_alerts"), 0);
});

Deno.test("départ : un trajet falsifié est refusé", () => {
  const refuse = (p: Record<string, unknown>) =>
    assertEquals(
      planOf(horaire(), { ...demande(), ...p }, h(7, 30)),
      null,
      JSON.stringify(p),
    );
  assert(planOf(horaire(), demande(), h(7, 30)));
  for (
    const p of [
      { trip: "<b>" },
      { trip: 5 },
      { start: "demain" },
      { start: iso(h(8, 10)).slice(0, -1) },
      { start: iso(h(6)) }, // deux heures avant le bus
      { start: iso(h(24 * 40)) },
      { lead: -1 },
      { lead: 1.5 },
      { lead: 3 * 60 * MIN },
      { follows: "oui" },
      { buses: [] },
      { buses: null },
      { buses: [null] },
      { buses: Array(6).fill(PREMIER) },
      { buses: [SECOND, PREMIER] },
      { buses: [{ ...PREMIER, id: "inconnue" }] },
      { buses: [{ ...PREMIER, midnight: MINUIT + 24 * 60 * MIN }] }, // pas de service ce jour-là
      { buses: [{ ...PREMIER, midnight: 1e300 }] },
      { buses: [{ ...PREMIER, on: 2, off: 1 }] },
      { buses: [{ ...PREMIER, off: 3 }] },
      { buses: [{ ...PREMIER, on: -1 }] },
      { buses: [{ ...PREMIER, gap: NaN }] },
    ]
  ) refuse(p);
  for (const x of [null, "x", []]) {
    assertEquals(planOf(horaire(), x, h(7, 30)), null);
  }
  // Ni lieu ni texte du navigateur dans ce qui est gardé.
  const plan = planOf(
    horaire(),
    { ...demande(), from: "12 rue X", lat: 47 },
    h(7, 30),
  );
  assertEquals(Object.keys(plan!).sort(), [
    "buses",
    "follows",
    "lead",
    "start",
    "trip",
  ]);
});

Deno.test("departOf : chemin jusqu'au premier bus, entre deux bus, et vélo", () => {
  const leg = (kind: string, de: number, a: number, run?: unknown) =>
    ({
      kind,
      start: iso(h(8, de)),
      end: iso(h(8, a)),
      run,
      from: { code: "st_v" },
    }) as unknown as TripLeg;
  const trajet = (...legs: TripLeg[]) =>
    ({ id: "k", start: legs[0].start, legs }) as Trip;
  const { gap: _a, ...un } = PREMIER, { gap: _b, ...deux } = SECOND;
  const bus = departOf(trajet(
    leg("walk", 10, 18),
    leg("bus", 20, 30, un),
    leg("walk", 30, 32),
    leg("bus", 36, 50, deux),
    leg("walk", 50, 55),
  ));
  assertEquals(bus, {
    ...demande({ trip: "k" }),
    dock: null,
    buses: [PREMIER, SECOND],
  });
  const velo = departOf(trajet(leg("walk", 0, 2), leg("bike", 2, 12)));
  assertEquals([velo.lead, velo.follows, velo.buses], [0, false, []]);
  assertEquals([velo.seen, velo.dock], [null, "st_v"]);

  // Le direct et la position de l'appareil bougent, pas les bus.
  assert(
    sameDepart(bus, { ...bus, start: iso(h(8, 25)), lead: 15 * MIN }),
  );
  assert(!sameDepart(bus, { ...bus, buses: [PREMIER] }));
  assert(!sameDepart(bus, { ...bus, buses: [PREMIER, { ...SECOND, off: 2 }] }));
  assert(!sameDepart(velo, { ...velo, start: iso(h(17)) }));
});

Deno.test("départ : demandée quand le bus a déjà du retard, on part de l'heure en direct", () => {
  const b = banc();
  b.set({ at: h(8, 12), live: direct([15, 15, 15]) });
  b.active(
    b.appareil(),
    demande({ start: iso(h(8, 25)), seen: iso(h(8, 35)) }),
  );
  assertEquals(b.avance(h(8, 28)), [
    ["08:14:15", "Préparez-vous : départ dans 10 min"],
    ["08:24:15", "Partez maintenant"],
  ]);
  assert(b.textes[1].includes("à 08:35"));

  // Vu pour la première fois en retard, sans que le site l'ait dit.
  const c = banc();
  c.active(c.appareil());
  c.avance(h(8, 1));
  c.set({ live: direct([15, 15, 15]) });
  assertEquals(c.avance(h(8, 28)), [
    ["08:03:15", "Ligne 1 : 08:35 au lieu de 08:20"],
    ["08:24:15", "Partez maintenant"],
  ]);
});

Deno.test("départ : un saut juste au moment de partir attend 1 min, pas plus", () => {
  const saut = (fin: number) => {
    const b = banc();
    b.active(b.appareil());
    b.set({ live: direct([0, 0, 0]) });
    b.avance(h(8, 9.75));
    b.set({ live: direct([39, 39, 39]) });
    const pendant = b.avance(h(8, fin));
    b.set({ live: direct([0, 0, 0]) });
    return [...pendant, ...b.avance(h(8, 15))].map(([t]) => t);
  };
  assertEquals(saut(10.25), ["08:10:30"]);
  assertEquals(saut(13)[0], "08:11:00");
});

Deno.test("départ : redémarrage avec un bus en retard, horaires chargés après les bus", () => {
  const b = banc();
  b.active(b.appareil());
  b.set({ live: direct([15, 15, 15]) });
  b.avance(h(8, 15)); // « Préparez-vous » à 8 h 14
  b.redemarre();
  b.set({ tt: null, live: [] });
  assertEquals(b.avance(h(8, 16.5)), []);
  b.set({ tt: horaire(), live: direct([15, 15, 15]) });
  assertEquals(b.avance(h(8, 28)), [["08:24:15", "Partez maintenant"]]);

  // Horaires jamais chargés : l'heure officielle enregistrée, et on le dit.
  const c = banc();
  c.active(c.appareil());
  c.redemarre();
  c.set({ tt: null });
  assertEquals(c.avance(h(8, 12)).map(([t]) => t), ["08:00:00", "08:10:00"]);
  assert(c.textes.every((t) => t.includes("est en panne")));
});

Deno.test("départ : une alerte reste reconnue après une nouvelle numérotation, un vélo ou un déplacement", () => {
  const b = banc(), x = b.appareil();
  b.active(x);
  const relu = {
    ...horaire(),
    blocks: [[course("z9", "1", [[0, 490], [1, 500], [2, 510]])]],
  };
  b.set({ tt: relu });
  const nouveau = demande({
    trip: "autre",
    lead: 12 * MIN,
    start: iso(h(8, 6)),
    buses: [{ ...PREMIER, id: "z9" }],
  });
  const [a] = listDeparts(b.db, x, relu);
  assert(sameDepart(a, nouveau));
  b.active(x, nouveau); // la remplace
  assertEquals(listDeparts(b.db, x, relu).map((a) => a.lead), [12 * MIN]);
  b.active(x, { ...nouveau, follows: false, start: iso(h(8, 3)) });
  assertEquals(listDeparts(b.db, x, relu).length, 1);
});

Deno.test("départ : demandée moins de 10 min avant, un retard est annoncé avant de partir", () => {
  const b = banc();
  b.set({ at: h(8, 5), live: direct([0, 0, 0]) });
  b.active(b.appareil());
  b.avance(h(8, 6));
  b.set({ live: direct([7, 7, 7]) });
  assertEquals(b.avance(h(8, 18)), [
    ["08:08:15", "Ligne 1 : 08:27 au lieu de 08:20"],
    ["08:16:15", "Partez maintenant"],
  ]);
});

Deno.test("départ : premier bus supprimé, toujours dit même si l'autre est incertain", () => {
  const b = banc();
  b.active(b.appareil(), demande({ buses: [PREMIER, SECOND] }));
  b.set({
    tt: { ...horaire(), blocks: [horaire().blocks[0].slice(1)] },
    live: direct(undefined, [9, 9]), // ligne 3 : première prévision, loin de l'horaire
    at: h(8),
  });
  assertEquals(b.avance(h(8, 5)), [["08:00:00", "Votre trajet a changé"]]);
});

Deno.test("départ : 300 alertes, dont 50 sur une course supprimée, vérifiées sans refaire la recherche", () => {
  // Une ligne de 400 courses de 30 arrêts.
  const lieux = Array.from({ length: 30 }, (_, i) => ({
    nom: `Arrêt ${i}`,
    lat: 0,
    lng: 0,
    code: `st_${i}`,
  }));
  const courses = Array.from(
    { length: 400 },
    (_, n) => course(`c${n}`, "1", lieux.map((_, i) => [i, 300 + n * 2 + i])),
  );
  const tt = { ...horaire(), stops: lieux, blocks: [courses] };
  const db = openDb(":memory:"), b = banc(db, tt);
  b.set({ at: h(7, 59) }); // toutes à moins d'une heure
  for (let i = 0; i < 300; i++) {
    const n = i < 50 ? 95 + (i % 5) : 100 + (i % 20); // 8 h 20 à 9 h 8
    const dep = h(5) + (n * 2 + 10) * MIN;
    b.active(
      b.appareil(`x${i}`),
      demande({
        start: iso(dep - 10 * MIN),
        buses: [{ ...PREMIER, id: `c${n}`, on: 10, off: 20 }],
      }),
    );
  }
  // Ces cinq courses et leurs voisines à moins de 10 min disparaissent.
  let lues = 0;
  const reste = courses.filter((_, n) => n < 85 || n > 109);
  const relu = { ...tt, blocks: [reste] };
  const dates = relu.dates;
  Object.defineProperty(relu, "stops", {
    get: () => (lues++, tt.stops),
  });
  Object.defineProperty(relu, "dates", { get: () => dates });
  b.set({ tt: relu });
  const passe = (t: number) => {
    lues = 0;
    const debut = performance.now();
    b.avance(t);
    return [performance.now() - debut, lues];
  };
  const [un, lu] = passe(h(7, 59)), [deux, relus] = passe(h(7, 59.25));
  console.log(`    ${un.toFixed(0)} ms, puis ${deux.toFixed(0)} ms`);
  assert(lu > 10_000 && relus < 1000, `${lu} puis ${relus} lectures`);
});

Deno.test("départ : station de vélos vide avant de partir, dite une fois ; sinon le nombre au départ", () => {
  const sansBus = demande({
    lead: 0,
    follows: false,
    seen: null,
    buses: [],
    dock: "st_v",
  });
  const essai = (d: DepartRequest, releves: [number, number][]) => {
    const b = banc();
    b.db.exec(
      "INSERT INTO bike_stations (code, nom, lat, lng, capacity) VALUES ('st_v', 'Madrid', 0, 0, 20)",
    );
    b.active(b.appareil(), d);
    const out: string[] = [];
    for (const [min, n] of [...releves, [75, -1]]) {
      out.push(...b.avance(h(7, min)).map(([, titre]) => titre));
      if (n < 0) break;
      b.db.prepare("INSERT INTO bike_status VALUES ('st_v', ?, ?, ?, 20)")
        .run(iso(h(7, min)), iso(h(7, min)), n);
    }
    return { out, dernier: b.textes.at(-1) };
  };
  // Départ à 8 h 10. Vide à 7 h 55, encore vide à 8 h 2 ; vélo en main au départ.
  assertEquals(essai(sansBus, [[55, 0], [62, 0], [66, 3]]), {
    out: [
      "Plus de vélo à Madrid",
      "Préparez-vous : départ dans 10 min",
      "Partez maintenant",
    ],
    dernier: "C'est l'heure de partir pour votre trajet. 3 vélos à Madrid.",
  });
  // Un vélo revient puis repart : dit une seule fois.
  assertEquals(
    essai(sansBus, [[60, 0], [63, 1], [65, 0]]).out.filter((x) =>
      x.startsWith("Plus")
    ),
    ["Plus de vélo à Madrid"],
  );
  // Relevé trop vieux au départ, ou ancien site sans la station : rien à en dire.
  for (
    const [d, r] of [[sansBus, [[45, 0]]], [{ ...sansBus, dock: undefined }, [[
      58,
      0,
    ]]]] as [DepartRequest, [number, number][]][]
  ) {
    assertEquals(essai(d, r), {
      out: ["Préparez-vous : départ dans 10 min", "Partez maintenant"],
      dernier: "C'est l'heure de partir pour votre trajet.",
    });
  }
  // Avec un bus ensuite, l'alerte du bus suit son cours.
  const avecBus = demande({ follows: false, dock: "st_v" });
  assertEquals(essai(avecBus, [[58, 0]]).out, [
    "Plus de vélo à Madrid",
    "Préparez-vous : départ dans 10 min",
    "Partez maintenant",
  ]);
});
