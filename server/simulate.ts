// Simulateur de journées de bus, pour essayer le modèle sur des situations jamais relevées (école, neige, manifestation…).
// Banc d'essai seulement : les effets sont des hypothèses tirées au hasard dans des plages plausibles, pas des mesures. Les
// bases produites ne servent jamais à l'entraînement en production, et rien ici n'est importé par main.ts ni worker.ts.
// 1. deno run --allow-read --allow-write=data --allow-net=archive-api.open-meteo.com server/simulate.ts figer
//    copie une fois la base et les horaires dans data/sim, et y télécharge la météo : un tirage ne dépend que de son numéro.
// 2. deno run --allow-read --allow-write=data server/simulate.ts <tirage> [sans-pluie]
import { basename } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { measure, pointAt, projectOnPath } from "../shared/geoUtils.ts";
import type { Measured } from "../shared/geoUtils.ts";
import { type Shape, shapesFromDb } from "./collector.ts";
import { type Db, openDb } from "./db.ts";
import {
  detectDisruptions,
  loadExternal,
  recordDisruption,
} from "./external.ts";
import { paceObs, parisTime } from "./features.ts";
import { seeded } from "./ml.ts";
import {
  loadArrivals,
  type Model,
  segmentTime,
  slotOf,
  trainModel,
} from "./predictor.ts";
import {
  activeServices,
  type CourseCount,
  parseGtfs,
  type Timetable,
} from "./timetable.ts";

const MIN = 60_000, HOUR = 3600_000, TICK = 30_000;
const DETOUR_M = 165; // de côté : hors de portée des arrêts et du seuil de déviation (80 m)
const DIR = "data/sim";
type Rand = () => number;
const between = (r: Rand, a: number, b: number) => a + (b - a) * r();

/** Zone où plus aucun bus n'avance entre `from` et `to` (manifestation, accident). */
export type Blocage = {
  lat: number;
  lng: number;
  rayon: number;
  from: number;
  to: number;
  annonce: boolean; // publiée dans les infos trafic d'Optymo
};
/** Rue fermée : les bus la contournent et sautent ses arrêts. */
export type Deviation = { lat: number; lng: number; rayon: number };
export type Jour = {
  blocages: Blocage[];
  deviations: Deviation[];
  greve: number; // part des services voiture absents
};
export const jourNormal = (): Jour => ({
  blocages: [],
  deviations: [],
  greve: 0,
});

/** Intensité des effets, propre à un tirage : ce que le modèle doit retrouver dans les données. */
export type Effets = {
  ecole: Map<string, [number, number]>; // ligne -> ralentissement de la pointe du matin et de celle du soir
  pluie: number; // à 2 mm/h et plus
  neige: number; // à 2 cm tombés en 12 h et plus
};
type Meteo = Map<number, [number, number, number]>; // comme External.weather

export type Monde = {
  shapes: Map<string, Shape>;
  paths: Map<string, Measured>;
  timetable: Timetable;
  model: Model; // médianes réelles, sans détail par créneau (trop peu de relevés : ce serait du bruit)
  alea: number[][]; // log-ratios réels des segments, par tiers de durée
  vacances: [number, number][];
  feries: Set<string>;
};

/** Ce que la simulation reprend du réel : tracés, horaires, temps médians et dispersion. */
export async function mondeReel(db: Db, gtfs: Uint8Array): Promise<Monde> {
  const shapes = shapesFromDb(db);
  const stops = db.prepare("SELECT code, lat, lng FROM stops").all() as {
    code: string;
    lat: number;
    lng: number;
  }[];
  const courses = db.prepare(
    "SELECT ligne, course, shape_id, COUNT(*) AS n FROM arrivals GROUP BY ligne, course, shape_id",
  ).all() as CourseCount[];
  const arrivals = loadArrivals(db, "2026-01-01", "2027-01-01");
  const model = { ...trainModel(arrivals, shapes), segSlot: new Map() };
  const obs = paceObs(model, arrivals, shapes)
    .map(({ seg, obs }) => ({ ms: seg.dt / Math.exp(obs.lr), lr: obs.lr }))
    .sort((a, b) => a.ms - b.ms);
  const tiers = Math.ceil(obs.length / 3);
  const ext = loadExternal(db, 0);
  return {
    shapes,
    paths: new Map([...shapes].map(([id, s]) => [id, measure(s.path)])),
    timetable: await parseGtfs(gtfs, shapes, stops, courses),
    model,
    alea: [0, 1, 2].map((k) =>
      obs.slice(k * tiers, (k + 1) * tiers).map((o) => o.lr)
    ),
    vacances: ext.vacations,
    feries: ext.holidays,
  };
}

/** Trapèze : 0 hors de [a, b], 1 au milieu, avec une rampe d'un quart d'heure. */
const pointe = (h: number, a: number, b: number) =>
  Math.max(0, Math.min(1, (h - a) * 4, (b - h) * 4));

const cumul = (m: Meteo, h: number, k: 0 | 1, n: number) =>
  Array.from({ length: n }, (_, i) => m.get(h - i)?.[k] ?? 0)
    .reduce((s, x) => s + x, 0);

/** Part (0 à 1) de l'effet maximal de la neige : manteau des 12 dernières heures, ou verglas. */
export function neigeAt(m: Meteo, t: number) {
  const h = Math.floor(t / HOUR);
  const gel = (m.get(h)?.[2] ?? 5) <= 0 && cumul(m, h, 0, 12) > 0.5;
  return Math.max(Math.min(1, cumul(m, h, 1, 12) / 2), gel ? 0.5 : 0);
}

/** Multiplicateur du temps de parcours de `ligne` à `t`. */
export function ralentissement(
  monde: Monde,
  e: Effets,
  m: Meteo,
  ligne: string,
  t: number,
) {
  const { day, hour } = parisTime(t);
  const classe = slotOf(t).startsWith("sem") && !monde.feries.has(day) &&
    !monde.vacances.some(([a, b]) => a <= t && t < b);
  const [matin, soir] = e.ecole.get(ligne) ?? [0, 0];
  const ecole = classe
    ? matin * pointe(hour, 6.9, 8.75) + soir * pointe(hour, 15.9, 18.25)
    : 0;
  const pluie = Math.min(1, (m.get(Math.floor(t / HOUR))?.[0] ?? 0) / 2);
  return (1 + ecole) * (1 + e.pluie * pluie) * (1 + e.neige * neigeAt(m, t));
}

type Etape = { t: number; along: number; hors: boolean }; // hors : sur une déviation
type Pos = {
  pupitre: string;
  ligne: string;
  course: string;
  t: number;
  lat: number;
  lng: number;
};
type Pass = Omit<Pos, "lat" | "lng"> & { shape: string; stop: string };

/** Portions [début, fin] (m) d'un tracé dans un cercle, avec 100 m de marge pour en sortir et y revenir. */
function portions(p: Measured, d: Deviation) {
  const out: [number, number][] = [];
  const end = p.lengths.at(-1)!;
  for (let s = 0; s < end; s += 25) {
    const { lat, lng } = pointAt(p, s);
    if (metres(lat, lng, d) > d.rayon) continue;
    const last = out.at(-1);
    if (last && s - 100 <= last[1]) last[1] = s + 100;
    else out.push([s - 100, s + 100]);
  }
  return out;
}
const metres = (lat: number, lng: number, c: { lat: number; lng: number }) =>
  Math.hypot((lat - c.lat) * 111_195, (lng - c.lng) * 74_900); // plan local, à la latitude de Belfort

/** Point d'un détour : à droite de la rue, sinon (virage, rue parallèle) du côté le plus éloigné des tracés de la ligne. */
export function detourAt(
  path: Measured,
  along: number,
  traces: Pick<Shape, "path">[],
) {
  const p = pointAt(path, along), k = DETOUR_M / 111_195;
  let mieux = p, loin = -1;
  for (const angle of [0, 180, 45, 90, 135, 225, 270, 315]) {
    const cap = (p.deg + angle) * Math.PI / 180;
    const q = {
      ...p,
      lat: p.lat - k * Math.sin(cap),
      lng: p.lng + k * Math.cos(cap) / Math.cos(p.lat * Math.PI / 180),
    };
    const d = Math.min(...traces.map((x) => projectOnPath(x.path, q).offset));
    if (d > 100) return q; // au-delà du seuil de déviation (80 m), avec une marge
    if (d > loin) mieux = q, loin = d;
  }
  return mieux;
}

/** Positions et passages des bus urbains d'une journée de service, triés par heure. */
export function simulerJour(
  monde: Monde,
  date: Temporal.PlainDate,
  effets: Effets,
  meteo: Meteo,
  jour: Jour,
  rand: Rand,
) {
  const midnight = date.toZonedDateTime({
    timeZone: "Europe/Paris",
    plainTime: "12:00",
  }).epochMilliseconds - 12 * HOUR;
  const services = activeServices(monde.timetable, date);
  const positions: Pos[] = [], passages: Pass[] = [];
  const traces = Map.groupBy(
    [...monde.shapes.values()].filter((s) => monde.paths.has(s.shape_id)),
    (s) => s.ligne,
  );
  const bloque = (lat: number, lng: number, t: number) =>
    jour.blocages.find((b) =>
      b.from <= t && t < b.to && metres(lat, lng, b) <= b.rayon
    );
  let bus = 0;
  for (const block of monde.timetable.blocks) {
    if (!services.has(block[0].service)) continue;
    if (!block.some((x) => x.shape_id.startsWith("U"))) continue; // suburbain : pas noté par le backtest
    const pupitre = String(1000 + bus++);
    if (rand() < jour.greve) continue;
    const age = between(rand, -12_000, 12_000); // décalage du boîtier GPS, stable pour un bus
    let libre = 0; // fin de la course précédente
    let dernier: { pos: Pos; run: number; along: number } | null = null;
    block.forEach((trip, run) => {
      const shape = monde.shapes.get(trip.shape_id);
      const depart = midnight + trip.dep * 1000;
      if (!shape?.shape_id.startsWith("U") || shape.stops.length < 2) {
        libre = Math.max(libre, midnight + trip.end * 1000);
        return;
      }
      const neige = neigeAt(meteo, depart);
      if (rand() < 0.1 * neige) return; // course supprimée
      const { stops, ligne } = shape, path = monde.paths.get(shape.shape_id)!;
      // Départ : à l'heure à une poignée de secondes près, parfois bien plus tard (relève, incident), surtout sous la neige.
      const retard = -Math.log(1 - rand() * 0.999) * 10_000 +
        (rand() < 0.085 + 0.2 * neige ? between(rand, 4, 17) * MIN : 0);
      const arrivee = libre ? libre + MIN / 2 : depart - 5 * MIN;
      let t = Math.max(arrivee, depart + retard);
      const etapes: Etape[] = [
        { t: Math.min(arrivee, t), along: stops[0].along, hors: false },
        { t, along: stops[0].along, hors: false },
      ];
      const fermes = jour.deviations.flatMap((d) => portions(path, d));
      const hors = (s: number) => fermes.some(([a, b]) => a <= s && s <= b);
      const detour = new Set<number>();
      const allure = 0.11 * (rand() + rand() + rand() - 1.6); // conducteur, charge : commun à la course
      for (let i = 0; i + 1 < stops.length; i++) {
        const a = stops[i].along, d = stops[i + 1].along - a;
        // Un bus en avance attend l'heure à certains arrêts.
        const prevu = trip.times.get(stops[i].code);
        const heure = midnight + (prevu?.dep ?? 0) * 1000 - 130_000;
        if (i && prevu && t < heure && rand() < 0.35) {
          etapes.push({ t: t = heure, along: a, hors: hors(a) });
        }
        const base = segmentTime(monde.model, shape, i, slotOf(t)).ms;
        const tiers = monde.alea[base < 50_000 ? 0 : base < 85_000 ? 1 : 2] ??
          [0];
        const dt = base *
          Math.exp(1.02 * tiers[Math.floor(rand() * tiers.length * 0.999)]) *
          (1 + allure) * (prevu && t > heure + 250_000 ? 0.94 : 1) * // en retard de 2 min et plus : il se presse
          ralentissement(monde, effets, meteo, ligne, t);
        const arret = Math.min(15_000, dt / 4), n = Math.ceil(d / 60);
        etapes.push({ t: t += arret, along: a, hors: hors(a) });
        for (let k = 1; k <= n; k++) {
          const s = a + d * k / n, at = pointAt(path, s);
          t += (dt - arret) / n;
          fermes.forEach(([x, y], j) => {
            if (s < x || s > y || detour.has(j)) return;
            detour.add(j), t += between(rand, 1.5, 4) * MIN;
          });
          etapes.push({ t, along: s, hors: hors(s) });
          for (let b; (b = bloque(at.lat, at.lng, t));) {
            etapes.push({
              t: t = b.to + rand() * 3 * MIN, // la file se vide peu à peu
              along: s,
              hors: hors(s),
            });
          }
        }
      }
      libre = t;
      // Retour au dépôt après la dernière course : le bus quitte son tracé, ce que nos relevés prennent pour une déviation.
      if (run === block.length - 1 && rand() < 0.4) {
        const end = stops.at(-1)!.along;
        etapes.push({ t: t + 20_000, along: end * 0.98, hors: true });
        etapes.push({ t: t + 5 * MIN, along: end * 0.6, hors: true });
      }
      // Relevés toutes les 30 s aux mêmes instants pour tous les bus, comme le collecteur.
      let k = 0;
      for (
        let tick = Math.ceil(etapes[0].t / TICK) * TICK;
        tick <= etapes.at(-1)!.t + TICK;
        tick += TICK
      ) {
        const vrai = tick + age + between(rand, -12_000, 12_000);
        while (k + 2 < etapes.length && etapes[k + 1].t <= vrai) k++;
        const x = etapes[k], y = etapes[k + 1];
        const part = Math.max(0, Math.min(1, (vrai - x.t) / (y.t - x.t || 1)));
        const along = x.along + (y.along - x.along) * part;
        const off = y.hors,
          p = off
            ? detourAt(path, along, traces.get(ligne)!)
            : pointAt(path, along);
        const pos: Pos = {
          pupitre,
          ligne,
          course: trip.course,
          t: tick,
          lat: +p.lat.toFixed(5),
          lng: +p.lng.toFixed(5),
        };
        const prev = dernier;
        if (prev && prev.pos.t >= tick) continue;
        if (
          prev?.run === run && prev.pos.lat === pos.lat &&
          prev.pos.lng === pos.lng &&
          Math.floor(prev.pos.t / MIN) === Math.floor(tick / MIN)
        ) continue; // `isRepeat` du collecteur
        positions.push(pos);
        // Passages interpolés entre deux relevés sur le tracé (`detectArrivals`), aucun pendant une déviation.
        if (prev?.run === run && !off && prev.along >= 0) {
          const dt = tick - prev.pos.t;
          for (const s of stops) {
            if (dt > 3 * MIN || s.along <= prev.along || s.along > along) {
              continue;
            }
            const at = prev.pos.t +
              (s.along - prev.along) / (along - prev.along) * dt;
            passages.push({
              pupitre,
              ligne,
              course: trip.course,
              t: at,
              shape: shape.shape_id,
              stop: s.code,
            });
          }
        }
        dernier = { pos, run, along: off ? -1 : along };
      }
    });
  }
  const byTime = (a: { t: number }, b: { t: number }) => a.t - b.t;
  return {
    positions: positions.sort(byTime),
    passages: passages.sort(byTime),
  };
}

/** Lignes dont un tracé passe dans la zone. */
const lignesDans = (monde: Monde, b: Blocage) => [
  ...new Set(
    [...monde.shapes.values()].filter((s) =>
      projectOnPath(s.path, b).offset <= b.rayon
    ).map((s) => s.ligne),
  ),
];

/** Base de simulation. Refuse la vraie base : rien de simulé ne doit pouvoir y entrer. */
export function ouvrirSim(path: string) {
  if (basename(path) === "optymo.db") {
    throw new Error("Refus d'écrire des données simulées dans optymo.db");
  }
  if (path !== ":memory:") {
    for (const f of [path, `${path}-wal`, `${path}-shm`]) {
      try {
        Deno.removeSync(f);
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      }
    }
  }
  const db = openDb(path);
  db.exec(
    "PRAGMA synchronous = OFF; CREATE TABLE fenetres (nom TEXT, de TEXT, split TEXT, a TEXT)",
  );
  return db;
}

const isoAt = (t: number) => new Date(t).toISOString();

/** Enregistre une journée dans l'ordre du temps, avec les perturbations que `detectDisruptions` y aurait vues en direct. */
export function enregistrer(
  db: Db,
  monde: Monde,
  jour: Jour,
  { positions, passages }: ReturnType<typeof simulerJour>,
) {
  const pos = db.prepare(
    "INSERT OR IGNORE INTO positions (pupitre, ligne, course, horodate, lat, lng, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const arr = db.prepare(
    "INSERT OR IGNORE INTO arrivals (pupitre, ligne, course, shape_id, stop_code, arrived_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  if (!positions.length) return;
  const byLine = Map.groupBy(
    [...monde.shapes.values()].filter((s) => s.shape_id.startsWith("U")),
    (s) => s.ligne,
  );
  const reads = { since: 0, last: 0 };
  let i = 0, j = 0;
  db.exec("BEGIN");
  const debut = positions[0].t, fin = positions.at(-1)!.t;
  for (let now = debut + 2 * MIN; now < fin + 4 * MIN; now += 2 * MIN) {
    for (; i < positions.length && positions[i].t + TICK <= now; i++) {
      const p = positions[i];
      pos.run(
        p.pupitre,
        p.ligne,
        p.course,
        isoAt(p.t),
        p.lat,
        p.lng,
        isoAt(p.t + TICK),
      );
    }
    for (; j < passages.length && passages[j].t + TICK <= now; j++) {
      const p = passages[j];
      arr.run(p.pupitre, p.ligne, p.course, p.shape, p.stop, isoAt(p.t));
    }
    reads.last = now;
    detectDisruptions(
      db,
      byLine,
      monde.timetable,
      { urb: reads, sub: reads },
      now,
    );
    jour.blocages.forEach((b, k) => {
      if (!b.annonce || now < b.from || now > b.to) return;
      const d = {
        kind: "info",
        label: "Manifestation",
        lignes: lignesDans(monde, b),
      };
      recordDisruption(db, "optymo", `sim-${b.from}-${k}`, d, now);
    });
  }
  db.exec("COMMIT");
}

/** Points de passage pris au hasard sur les lignes 1 à 5 : centre d'une rue fermée ou d'un accident. */
function auHasard(monde: Monde, r: Rand) {
  const urbains = [...monde.shapes.values()].filter((s) =>
    s.shape_id.startsWith("U") && Number(s.ligne) <= 5
  );
  const s = urbains[Math.floor(r() * urbains.length * 0.999)];
  const p = monde.paths.get(s.shape_id)!;
  return pointAt(p, between(r, 0.15, 0.85) * p.lengths.at(-1)!);
}
const CENTRE = { lat: 47.6379, lng: 6.8583 }; // place Corbis, où passent les lignes 1 à 5
const manifestation = (r: Rand, from: number): Blocage => ({
  lat: CENTRE.lat + between(r, -0.003, 0.003),
  lng: CENTRE.lng + between(r, -0.004, 0.004),
  rayon: between(r, 200, 450),
  from,
  to: from + between(r, 10, 45) * MIN,
  annonce: r() < 0.5,
});
const accident = (monde: Monde, r: Rand, from: number): Blocage => ({
  ...auHasard(monde, r),
  rayon: 60,
  from,
  to: from + between(r, 8, 30) * MIN,
  annonce: false,
});

type Scenario = {
  nom: string;
  date: string;
  heures: [number, number]; // fenêtre de test, heure de Paris
  meteo?: (r: Rand) => (h: number) => [number, number, number]; // h : heure de Paris ; sinon temps sec
  jour?: (monde: Monde, r: Rand, minuit: number) => Jour;
};
const SEC: [number, number, number] = [0, 0, 5];
const averse = (r: Rand) => {
  const mm = between(r, 1, 4);
  return (h: number): [number, number, number] =>
    h >= 5 && h < 12 ? [mm, 0, 5] : SEC;
};
const neige = (r: Rand) => {
  const cm = between(r, 0.4, 1.5);
  return (h: number): [number, number, number] =>
    h >= 3 && h < 9 ? [cm, cm, -1] : [0, 0, -1];
};
const MARDI = "2027-02-02"; // après quatre semaines d'école
/** Un blocage pendant la journée ; la fenêtre de test est calée sur lui (`fenetre`). */
const bloquerA =
  (f: (monde: Monde, r: Rand, from: number) => Blocage) =>
  (monde: Monde, r: Rand, minuit: number): Jour => ({
    ...jourNormal(),
    blocages: [f(monde, r, minuit + between(r, 9.5, 16) * HOUR)],
  });
export const SCENARIOS: Scenario[] = [
  { nom: "rentree", date: "2027-01-04", heures: [6.5, 9] },
  { nom: "ecole_s1", date: "2027-01-07", heures: [6.5, 9] },
  { nom: "vacances_fev", date: "2027-02-15", heures: [6.5, 9] },
  { nom: "normal", date: MARDI, heures: [7, 9.5] },
  { nom: "soir", date: MARDI, heures: [16, 18.5] },
  { nom: "pluie", date: MARDI, heures: [7, 9.5], meteo: averse },
  { nom: "neige", date: MARDI, heures: [7, 9.5], meteo: neige },
  { nom: "cumul", date: "2027-02-01", heures: [6.5, 9], meteo: neige },
  {
    nom: "manif",
    date: MARDI,
    heures: [0, 0],
    jour: bloquerA((_, r, from) => manifestation(r, from)),
  },
  { nom: "accident", date: MARDI, heures: [0, 0], jour: bloquerA(accident) },
  {
    nom: "deviation",
    date: MARDI,
    heures: [7, 9.5],
    jour: (monde, r) => ({
      ...jourNormal(),
      deviations: [{
        ...auHasard(monde, r),
        rayon: between(r, 100, 250),
      }],
    }),
  },
  {
    nom: "greve",
    date: MARDI,
    heures: [7, 9.5],
    jour: (_, r) => ({ ...jourNormal(), greve: between(r, 0.3, 0.6) }),
  },
];
/** Témoin d'un monde où la pluie n'a aucun effet, ni avant ni le jour du test : le modèle ne doit rien inventer. */
const PLUIE_TEMOIN: Scenario = {
  nom: "pluie_temoin",
  date: MARDI,
  heures: [7, 9.5],
  meteo: averse,
};

const METEO =
  "https://archive-api.open-meteo.com/v1/archive?latitude=47.64&longitude=6.86&start_date=2012-12-01&end_date=2026-02-28&hourly=precipitation,snowfall,temperature_2m&timezone=UTC";
const DEBUT = Temporal.PlainDate.from("2026-12-21"); // premier jour du GTFS
export const rng = (...graines: (number | string)[]) => {
  let h = 2166136261;
  for (const c of graines.join("|")) {
    h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  }
  const r = seeded((h ^ (h >>> 13)) & 0x7fffffff);
  for (let i = 0; i < 5; i++) r();
  return r;
};

/** Copie figée de la base et des horaires, et météo des hivers passés à Belfort. */
async function figer() {
  Deno.mkdirSync(DIR, { recursive: true });
  const reel = new DatabaseSync("data/optymo.db", { readOnly: true });
  await backup(reel, `${DIR}/base.db`);
  reel.close();
  Deno.copyFileSync("data/gtfs.zip", `${DIR}/gtfs.zip`);
  const res = await fetch(METEO, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`météo : HTTP ${res.status}`);
  Deno.writeTextFileSync(`${DIR}/meteo.json`, await res.text());
}

/** Historique d'un tirage, du 21 décembre au dernier scénario, et une base par scénario. */
async function tirage(n: number, sansPluie: boolean) {
  const reel = new DatabaseSync(`${DIR}/base.db`, { readOnly: true });
  const monde = await mondeReel(reel, Deno.readFileSync(`${DIR}/gtfs.zip`));
  const scenarios = sansPluie ? [PLUIE_TEMOIN] : SCENARIOS;
  const r0 = rng(n, "effets");
  const effets: Effets = {
    ecole: new Map(
      ["1", "2", "3", "4", "5"].map((
        l,
      ) => [l, [between(r0, 0.1, 0.4), between(r0, 0.1, 0.4)]]),
    ),
    pluie: sansPluie ? 0 : between(r0, 0.03, 0.12),
    neige: between(r0, 0.15, 0.6),
  };
  const path = `${DIR}/historique-${n}${sansPluie ? "-sec" : ""}.db`;
  const db = ouvrirSim(path);
  for (
    const [t, cols] of [
      ["stops", "code, nom, lat, lng"],
      ["lines", "shape_id, ligne, color, path, updated_at"],
      ["holidays", "day, label"],
      ["vacations", "start, end, label"],
    ]
  ) {
    const up = db.prepare(
      `INSERT INTO ${t} (${cols}) VALUES (${
        cols.split(",").map(() => "?").join(", ")
      })`,
    );
    for (const row of reel.prepare(`SELECT ${cols} FROM ${t}`).all()) {
      up.run(...Object.values(row));
    }
  }
  reel.close();

  // Météo d'un hiver passé de Belfort (archives Open-Meteo), aux mêmes dates.
  const h = JSON.parse(Deno.readTextFileSync(`${DIR}/meteo.json`)).hourly as {
    time: string[];
    precipitation: number[];
    snowfall: number[];
    temperature_2m: number[];
  };
  const hiver = 2012 + (n * 5) % 14; // 14 hivers complets, parcourus dans le désordre
  const saveMeteo = (db: Db, m: Meteo) => {
    const up = db.prepare(
      "INSERT OR REPLACE INTO weather (hour, precip, snow, temp) VALUES (?, ?, ?, ?)",
    );
    for (const [k, v] of m) up.run(isoAt(k * HOUR), ...v);
  };
  const meteo: Meteo = new Map();
  h.time.forEach((t, i) => {
    const an = Number(t.slice(0, 4)), mois = t.slice(5, 7);
    if (an !== hiver + (mois === "12" ? 0 : 1)) return;
    if (!["12", "01", "02"].includes(mois)) return;
    const jour = `${mois === "12" ? 2026 : 2027}-${t.slice(5)}:00Z`;
    if (t.slice(5, 10) === "02-29") return;
    meteo.set(Date.parse(jour) / HOUR, [
      h.precipitation[i],
      h.snowfall[i],
      h.temperature_2m[i],
    ]);
  });
  // Veille de chaque scénario au sec dès midi : sinon la neige de cet hiver-là déborderait sur une journée « normale ».
  for (const s of scenarios) {
    const minuit = Temporal.PlainDate.from(s.date)
      .toZonedDateTime("Europe/Paris").epochMilliseconds;
    for (let k = -12; k < 0; k++) meteo.set(minuit / HOUR + k, SEC);
  }
  saveMeteo(db, meteo);

  let travaux: { d: Deviation; jours: number } | null = null;
  const fin = scenarios.map((s) => s.date).sort().at(-1)!;
  for (let date = DEBUT;; date = date.add({ days: 1 })) {
    const minuit = date.toZonedDateTime("Europe/Paris").epochMilliseconds;
    for (const s of scenarios.filter((s) => s.date === date.toString())) {
      const r = rng(n, s.nom),
        jour = s.jour?.(monde, r, minuit) ??
          jourNormal();
      const temps = s.meteo?.(r) ?? (() => SEC);
      const m: Meteo = new Map(meteo);
      for (let k = 0; k < 26; k++) m.set(minuit / HOUR + k, temps(k));
      const file = `${DIR}/${s.nom}-${n}.db`;
      ouvrirSim(file).close();
      await backup(db, file);
      const copie = openDb(file);
      saveMeteo(copie, m);
      enregistrer(
        copie,
        monde,
        jour,
        simulerJour(monde, date, effets, m, jour, r),
      );
      const b = jour.blocages[0];
      const [de, a] = b
        ? [b.from - 5 * MIN, b.to + 45 * MIN]
        : s.heures.map((x) => minuit + x * HOUR);
      copie.prepare("INSERT INTO fenetres VALUES (?, ?, ?, ?)").run(
        s.nom,
        isoAt(Math.max(minuit - 28 * 24 * HOUR, Date.parse("2026-12-20"))),
        isoAt(de),
        isoAt(a),
      );
      copie.close();
    }
    if (date.toString() === fin) break;
    // Jour ordinaire de l'historique : un événement de temps en temps, pour que le modèle ait de quoi apprendre.
    const r = rng(n, date.toString(), sansPluie ? "sec" : ""),
      jour = jourNormal();
    if (r() < 0.07) {
      jour.blocages.push(manifestation(r, minuit + between(r, 9, 17) * HOUR));
    }
    while (r() < 0.25) {
      jour.blocages.push(accident(monde, r, minuit + between(r, 7, 20) * HOUR));
    }
    if (!travaux && r() < 0.06) {
      const d = { ...auHasard(monde, r), rayon: between(r, 100, 250) };
      travaux = { d, jours: 1 + Math.floor(r() * 5) };
    }
    if (travaux) {
      jour.deviations.push(travaux.d);
      if (--travaux.jours <= 0) travaux = null;
    }
    if (r() < 0.02) jour.greve = between(r, 0.3, 0.6);
    enregistrer(
      db,
      monde,
      jour,
      simulerJour(monde, date, effets, meteo, jour, r),
    );
    // Les positions ne servent qu'au jour testé (et à la détection du lendemain) : gardées, elles pèseraient 200 Mo.
    db.prepare("DELETE FROM positions WHERE fetched_at < ?").run(isoAt(minuit));
  }
  db.close();
  for (const f of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      Deno.removeSync(f);
    } catch { /* déjà absent */ }
  }
}

if (import.meta.main) {
  if (Deno.args[0] === "figer") await figer();
  else await tirage(Number(Deno.args[0]), Deno.args[1] === "sans-pluie");
}
