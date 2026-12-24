import { assertEquals } from "@std/assert";
import { makeShape } from "./collector.ts";
import { type Db, openDb } from "./db.ts";
import {
  cancelAlert,
  checkAlerts,
  followBus,
  followRun,
  listAlerts,
  type Live,
  LOST_MS,
  type Ride,
  ringAt,
  runKey,
  type Served,
  servedStops,
} from "./getOffAlerts.ts";
import { emptyModel, predict } from "./predictor.ts";
import type { GtfsTrip, Timetable } from "./timetable.ts";

// Ligne droite vers le nord : 0,009° ≈ 1 km. Sans historique, un bus fait 5 m/s : 200 s de A à B, 40 s de C à D, 100 s de D à E.
const at = (km: number) => ({ lat: 47 + km * 0.0089932, lng: 6.8 });
const KM = { A: 0, B: 1, C: 2, D: 2.2, E: 2.7 };
const stops = Object.entries(KM).map(([code, km]) => ({
  code,
  nom: `Arrêt ${code}`,
  ...at(km),
}));
const shape = makeShape("UN1", "1", [at(0), at(2.7)], stops);
const back = makeShape("UN2", "1", [at(2.7), at(0)], stops);
const T0 = Date.parse("2026-12-24T08:00:00.000Z");
const S = 1000, MIN = 60 * S;
const MIDNIGHT = T0 - 8 * 3600 * S;

const trip = {
  id: "c1",
  ligne: "1",
  seq: Int32Array.from(
    [0, 200, 400, 440, 540].flatMap((
      s,
      i,
    ) => [i, 8 * 3600 + s, 8 * 3600 + s]),
  ),
} as GtfsTrip;
const RUN = runKey(trip.id, MIDNIGHT);

/** Un serveur : base, un appareil, et le bus `p` tel que son dernier relevé le montre. */
function bench(device = "a") {
  const db = openDb(":memory:");
  for (const s of stops) {
    db.prepare("INSERT INTO stops VALUES (?, ?, ?, ?)")
      .run(s.code, s.nom, s.lat, s.lng);
  }
  const id = Number(
    db.prepare(
      "INSERT INTO push_devices (endpoint, p256dh, auth, vapid_key, created_at) VALUES (?, '', '', '', '')",
    ).run(device).lastInsertRowid,
  );
  const rides = new Map<string, Ride>();
  const live: Live = { ride: (p) => rides.get(p), busOf: () => undefined };
  let since = T0 - 60 * MIN;
  return {
    db,
    id,
    live,
    rides,
    /** Relevé du bus à `km`, à `t` secondes de T0. */
    see(km: number, t: number, more: Partial<Ride> = {}) {
      const on = more.shape ?? shape;
      const along = (on === back ? 2.7 - km : km) * 1000;
      const ride: Ride = {
        pupitre: "p",
        course: "E",
        run: RUN,
        shape: on,
        along,
        at: T0 + t * S,
        eta: (k) =>
          predict(emptyModel(), on, along, T0 + t * S, k)?.eta ?? null,
        leaves: 0,
        ...more,
      };
      rides.set(ride.pupitre, ride);
      return ride;
    },
    /** Passe toutes les 5 s de `from` à `to` (s) ; rend les nouveaux envois : [heure (s), titre]. */
    run(from: number, to: number): [number, string][] {
      const n = sent(db).length;
      for (let t = from; t <= to; t += 5) {
        checkAlerts(db, () => live, since, T0 + t * S);
      }
      return sent(db).slice(n).map((
        m,
      ) => [(Date.parse(m.created_at) - T0) / S, m.title]);
    },
    restart: (t: number) => void (since = T0 + t * S),
  };
}
const sent = (db: Db) =>
  db.prepare("SELECT * FROM notifications ORDER BY id").all() as {
    created_at: string;
    expires_at: string;
    title: string;
    body: string;
    urgency: string;
    url: string;
  }[];
const left = (db: Db) =>
  (db.prepare("SELECT COUNT(*) AS n FROM getoff_alerts").get() as {
    n: number;
  }).n;
const served: Served = stops.map(({ nom }, rank) => ({ nom, rank }));
const journey = { trip, midnight: MIDNIGHT, on: 0, off: 4 };
const NEXT = "Descendez au prochain arrêt", SOON = "Préparez-vous à descendre";

Deno.test("descente : trajet normal, une seule alerte au passage à l'arrêt précédent", () => {
  const b = bench();
  // De D (2,2 km) à E : 100 s. Vu à 1 km à T0 : D dans 240 s.
  assertEquals(followBus(b.db, b.id, b.see(1, 0), "E", served), null);
  assertEquals(b.run(0, 175), []);
  assertEquals(listAlerts(b.db, b.id, T0 + 60 * S), [{
    id: 1,
    run: "",
    pupitre: "p",
    stop: { code: "E", nom: "Arrêt E" },
    state: "following",
  }]);
  b.see(2, 190);
  assertEquals(b.run(200, 400), [[230, NEXT]]);
  const [m] = sent(b.db);
  assertEquals(m.body, "Arrêt E, juste après Arrêt D. Ligne 1.");
  assertEquals([m.urgency, m.url], ["high", "#/carte/bus/p"]);
  assertEquals(Math.round((Date.parse(m.expires_at) - T0) / S), 330); // heure prévue à E
  assertEquals(left(b.db), 0);
});

Deno.test("descente : arrêts rapprochés, prévenu avant l'arrêt précédent sans dire « prochain »", () => {
  const b = bench();
  // C à 200 s, D à 240 s : 75 s avant D.
  followBus(b.db, b.id, b.see(1, 0), "D", served);
  assertEquals(b.run(0, 300), [[165, SOON]]);
});

Deno.test("descente : deux arrêts passés entre deux relevés", () => {
  const b = bench();
  // Plus lent que prévu puis d'un coup après D : le relevé suivant fait sonner tout de suite.
  followBus(b.db, b.id, b.see(1, 0), "E", served);
  b.run(0, 30);
  b.see(2.4, 60);
  assertEquals(b.run(65, 100), [[65, NEXT]]);
  // Relevé déjà après l'arrêt de descente : plus rien, l'alerte est effacée.
  followBus(b.db, b.id, b.see(1, 100), "D", served);
  b.see(2.5, 130);
  assertEquals(b.run(135, 400), []);
  assertEquals(left(b.db), 0);
});

Deno.test("descente : déjà entre les deux derniers arrêts, tout de suite ; au terminus, au départ", () => {
  const b = bench();
  followBus(b.db, b.id, b.see(2.25, 0), "E", served);
  assertEquals(b.run(0, 0), [[0, NEXT]]);
  const leaves = T0 + 600 * S;
  const waiting = b.see(0, 0, { leaves, eta: (k) => leaves + k * 200 * S });
  assertEquals(ringAt(waiting, 1, 0).due, leaves);
});

Deno.test("descente : suivi perdu un moment, la prévision suffit ; plus longtemps, un seul message", () => {
  const b = bench();
  followBus(b.db, b.id, b.see(1.8, 0), "E", served); // D dans 80 s
  b.run(0, 10);
  b.rides.clear();
  assertEquals(b.run(15, 200), [[80, SOON]]);

  const far = bench();
  followBus(far.db, far.id, far.see(0, 0), "E", served); // D dans 440 s
  far.run(0, 0);
  far.rides.clear();
  assertEquals(far.run(0, 400), [[
    LOST_MS / S + 5,
    "Nous ne voyons plus votre bus",
  ]]);
  assertEquals(listAlerts(far.db, far.id, T0 + 400 * S)[0].state, "lost");
  // Il réapparaît : l'alerte part quand même.
  far.see(2, 410);
  assertEquals(far.run(415, 600), [[450, NEXT]]);
});

Deno.test("descente : redémarrage, ni doublon ni fausse alerte", () => {
  const b = bench();
  followBus(b.db, b.id, b.see(1, 0), "E", served);
  b.run(0, 100);
  // Dix minutes d'arrêt : l'arrêt est sans doute passé, on se tait.
  b.rides.clear();
  b.restart(700);
  assertEquals(b.run(700, 1400), []);
  // Arrêt juste après la mise en file : la même clé ne repart pas.
  followBus(b.db, b.id, b.see(2.25, 1400), "E", served);
  const row = b.db.prepare("SELECT * FROM getoff_alerts").get()!;
  assertEquals(b.run(1400, 1400).length, 1);
  b.db.prepare(
    `INSERT INTO getoff_alerts VALUES (${Object.keys(row).map(() => "?")})`,
  ).run(...Object.values(row));
  assertEquals(b.run(1405, 1410), []);
  assertEquals(left(b.db), 0);
});

Deno.test("descente : annulée, remplacée, appareil désabonné", () => {
  const b = bench();
  followBus(b.db, b.id, b.see(1, 0), "D", served);
  followBus(b.db, b.id, b.see(1, 0), "E", served); // une seule depuis un bus
  assertEquals(listAlerts(b.db, b.id).map((a) => a.stop.code), ["E"]);
  const { id } = listAlerts(b.db, b.id)[0];
  cancelAlert(b.db, b.id + 1, id); // un autre appareil ne peut pas
  assertEquals(left(b.db), 1);
  cancelAlert(b.db, b.id, id);
  assertEquals(b.run(0, 600), []);
  followBus(b.db, b.id, b.see(1, 0), "E", served);
  b.db.exec("DELETE FROM push_devices");
  b.run(0, 0);
  assertEquals(left(b.db), 0);
});

Deno.test("descente : le bus change de destination, ou repart du terminus", () => {
  const b = bench();
  followBus(b.db, b.id, b.see(1, 0), "E", served);
  b.run(0, 30);
  b.see(1.2, 60, { course: "Dépôt" });
  assertEquals(b.run(60, 400), [[60, "Votre bus change de destination"]]);
  assertEquals(left(b.db), 0);
  // Descente au terminus : prévenu avant que le bus n'affiche le retour, et plus rien ensuite.
  followBus(b.db, b.id, b.see(2, 500), "E", served);
  assertEquals(b.run(500, 545), [[540, NEXT]]);
  b.see(2.6, 700, { course: "A", shape: back, run: "autre" });
  assertEquals(b.run(700, 900), []);
});

Deno.test("descente : arrêt sauté, le bus hors de son tracé", () => {
  const b = bench();
  followBus(b.db, b.id, b.see(1, 0), "D", served);
  b.run(0, 100);
  b.rides.delete("p"); // déviation : relevés reçus, mais bus non situé
  assertEquals(b.run(105, 200), [[165, SOON]]);
  b.see(2.6, 210);
  assertEquals(b.run(215, 400), []);
});

Deno.test("descente : trajet dont le bus n'est pas encore connu, puis remplacé au départ", () => {
  const b = bench();
  assertEquals(
    followRun(b.db, b.id, journey, shape, served, T0 - 10 * MIN),
    null,
  );
  assertEquals(b.run(-600, -300), []);
  assertEquals(listAlerts(b.db, b.id, T0 - 300 * S)[0].state, "waiting");
  // Bus trouvé, encore sur sa course précédente : il s'éloigne, sans effet.
  let bus = "vieux";
  let asked = 0;
  b.live.busOf = (run) => (asked++, run === RUN ? bus : undefined);
  assertEquals([b.run(-3700, -3650), asked], [[], 0]); // trop tôt pour le chercher
  b.see(2.4, -200, { pupitre: "vieux", run: "avant" });
  assertEquals(b.run(-200, -100), []);
  // Un autre bus fait finalement la course, et part de A.
  bus = "p";
  b.see(0, 0, { leaves: 0 });
  b.see(0.5, 90);
  assertEquals(b.run(95, 100), []);
  assertEquals(listAlerts(b.db, b.id, T0 + 100 * S)[0].pupitre, "p");
  // Monté : c'est ce bus-là qui est suivi, même si l'horaire désigne un autre.
  bus = "autre";
  b.see(2.1, 400);
  assertEquals(b.run(405, 500), [[420, NEXT]]);
});

Deno.test("descente : bus d'un trajet jamais vu, un seul message après l'heure du départ", () => {
  const b = bench();
  followRun(b.db, b.id, journey, shape, served, T0 - 10 * MIN);
  assertEquals(b.run(-600, 1000), [[
    LOST_MS / S + 5,
    "Nous ne voyons pas votre bus",
  ]]);
  b.run(1005, 540 + 20 * 60 + 5);
  assertEquals(left(b.db), 0); // périmée 20 min après l'arrivée prévue
});

Deno.test("descente : trajet d'un seul arrêt, pas avant l'approche du bus", () => {
  const b = bench();
  followRun(b.db, b.id, { ...journey, on: 2, off: 3 }, shape, served, T0);
  b.live.busOf = () => "p";
  b.see(1, 0); // C dans 200 s, D dans 240 s
  assertEquals(b.run(0, 300), [[170, SOON]]);
});

Deno.test("descente : demandes refusées", () => {
  const b = bench();
  const ride = b.see(1.5, 0);
  for (const stop of ["A", "B", "Z"]) {
    assertEquals(followBus(b.db, b.id, ride, stop, served), "stop", stop);
  }
  for (const [on, off] of [[4, 4], [3, 1], [-1, 2], [0, 5]]) {
    assertEquals(
      followRun(b.db, b.id, { ...journey, on, off }, shape, served, T0),
      "stop",
    );
  }
  assertEquals(
    followRun(b.db, b.id, journey, shape, served, T0 + 60 * MIN),
    "stop", // course finie
  );
  const unknown = served.with(4, { nom: "Inconnu", rank: -1 });
  assertEquals(
    followRun(b.db, b.id, journey, shape, unknown, T0),
    "stop",
  );
  for (let i = 0; i < 10; i++) {
    assertEquals(
      followRun(
        b.db,
        b.id,
        { ...journey, trip: { ...trip, id: `c${i}` } },
        shape,
        served,
        T0,
      ),
      null,
    );
  }
  assertEquals(followBus(b.db, b.id, ride, "E", served), "limit");
  assertEquals(left(b.db), 10);
});

Deno.test("descente : arrêts desservis d'après l'horaire, reliés par le nom sans notre code", () => {
  const { db } = bench();
  const seq = (ranks: number[]) => ({
    seq: Int32Array.from(ranks.flatMap((r) => [r, 0, 0])),
  } as GtfsTrip);
  const gtfs = {
    stops: [
      { nom: "Arrêt A", code: "A" },
      { nom: "ARRET C", code: null }, // B n'est pas desservi, C n'a pas notre code
      { nom: "Ailleurs", code: null },
      { nom: "Arrêt E", code: "E" },
    ],
  } as Timetable;
  const list = servedStops(db, gtfs, seq([0, 1, 2, 3]), shape);
  assertEquals(list.map((s) => s.rank), [0, 2, -1, 4]);
  // L'arrêt précédent est celui où le bus s'arrête vraiment.
  const b = bench();
  followBus(b.db, b.id, b.see(0, 0), "C", list);
  const { body } = b.db.prepare("SELECT body FROM getoff_alerts").get() as {
    body: string;
  };
  assertEquals(body, "Arrêt C, juste après Arrêt A. Ligne 1.");
});
