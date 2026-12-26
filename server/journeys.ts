import type { Shape } from "./collector.ts";
import {
  type Accessible,
  type GtfsTrip,
  serviceDays,
  type Timetable,
  type Trip,
  TRIP_MATCH_MS,
} from "./timetable.ts";

// Recherche de trajets : à pied, en bus, à vélo Optymo (de station à station) ou les trois. Méthode RAPTOR : un tour par bus
// pris. Fonctions pures ; les rues, les prévisions et l'affichage sont l'affaire de tripWorker.ts.

const MIN = 60_000;
export const BOARD_MS = MIN; // à l'arrêt au moins 1 min avant le bus
const AHEAD_MS = 2 * MIN; // pour le premier bus, on conseille d'y être 2 min avant : 8 % passent plus d'1 min en avance
// Attente en deçà de laquelle une correspondance est dite serrée : les deux bus suivis en direct, ou l'un des deux à
// l'horaire théorique. Au seuil, une sur dix est ratée. Mesuré sur 30 000 passages urbains du 21 au 23/12/2026 : à
// l'horaire, 24 % ratées à 2 min, 14 % à 4, 10 % à 5, 6 % à 8 ; en direct, vu 8 à 15 min avant, 9 % à 2 min et 3 % à 3
// (16 % et 9 % vu 15 à 25 min avant).
const TIGHT_LIVE_MS = 3 * MIN;
const TIGHT_PLANNED_MS = 5 * MIN;

const WINDOW_MS = 60 * MIN; // départs proposés pendant une heure...
const ENOUGH = 6; // ... ou plus tard, tant qu'il y a moins de trajets en bus que cela (après 6 h, tant qu'il n'y en a aucun)
const MAX_WAIT_MS = 6 * 60 * MIN;
const LONG_MS = 60 * MIN; // entre deux bus : proposé seulement s'il n'y a rien d'autre (la nuit entière, sinon)
const STEP_MS = 4 * MIN; // au plus une recherche toutes les 4 min de départ : les lignes du centre passent sans arrêt
export const UNSURE_MS = 10 * MIN; // en fauteuil, retard compté (supposé) à un trajet dont un accès est inconnu : un trajet sûr passe devant
const REACH_MS = 4 * 60 * MIN; // courses examinées d'abord : celles des 4 heures suivantes
const HORIZON_MS = 12 * 60 * MIN; // puis, s'il n'y a rien (nuit, dimanche), des 12 heures suivantes
/** Période où chercher des bus et des vélos. */
export const tripWindow = (at: number, arriveBy: boolean): [number, number] =>
  arriveBy ? [at - HORIZON_MS, at] : [at, at + HORIZON_MS];
const MAX_BANS = 8;
export const MAX_TRIPS = 12;

/** Course d'un jour donné. Heures en ms epoch à chaque arrêt (rang dans `Timetable.stops`), NaN aux arrêts déjà passés. */
export type Run = {
  trip: GtfsTrip;
  midnight: number;
  stops: number[];
  arr: number[];
  dep: number[];
  pupitre: string | null; // bus qui la fait, si nos prévisions remplacent l'horaire
};

/** Course à l'horaire théorique. */
export function runOf(trip: GtfsTrip, midnight: number): Run {
  const run: Run = {
    trip,
    midnight,
    stops: [],
    arr: [],
    dep: [],
    pupitre: null,
  };
  for (let i = 0; i < trip.seq.length; i += 3) {
    run.stops.push(trip.seq[i]);
    run.arr.push(midnight + trip.seq[i + 1] * 1000);
    run.dep.push(midnight + trip.seq[i + 2] * 1000);
  }
  return run;
}

/** Courses qui roulent entre `from` et `until`, à l'horaire théorique ; en fauteuil, sans celles dites non accessibles. */
export function runsBetween(
  tt: Timetable,
  from: number,
  until: number,
  wheelchair = false,
) {
  const trips = new Set([...tt.trips.values(), ...tt.blocks].flat());
  const out: Run[] = [];
  for (const { midnight, services } of serviceDays(tt, from, until)) {
    for (const trip of trips) {
      if (
        !services.has(trip.service) || midnight + trip.end * 1000 < from ||
        midnight + trip.dep * 1000 > until ||
        (wheelchair && trip.accessible === false)
      ) continue;
      out.push(runOf(trip, midnight));
    }
  }
  return out;
}

/** Bus suivi en direct : sa course, et notre prévision (ms) aux arrêts devant lui dont nous connaissons le code, dans l'ordre. */
export type Live = {
  id: string;
  midnight: number;
  pupitre: string;
  etas: [string, number][];
};

/** Un bus qui attend son départ est souvent un peu après son premier arrêt. */
export const TERMINUS_M = 100;
/** Départ (ms) d'un bus encore au terminus avant l'heure de sa course, 0 sinon. */
export function departureOf(
  { midnight, gtfs }: Pick<Trip, "midnight" | "gtfs">,
  { shape: { stops }, along }: { shape: Shape; along: number },
  now: number,
) {
  const start = midnight + gtfs.dep * 1000;
  return start > now && along - stops[0].along <= TERMINUS_M ? start : 0;
}
/**
 * Prévisions (`eta`, au rang d'un arrêt du tracé) à garder pour la course en cours d'un bus situé à `along`.
 * Encore au terminus : son heure de départ seule, donc toute la course à l'horaire. Sinon le bus, 1 m après l'arrêt, y serait
 * dit passé, et `estimate` le fait parfois partir tout de suite.
 * `sure` : course connue par ses passages. D'après sa seule position, un bus garé au bout d'une boucle semble la recommencer :
 * rien au-delà du retard admis pour rattacher un bus à une course.
 */
export function etasAhead(
  trip: Trip,
  sure: boolean,
  { shape, along }: { shape: Shape; along: number },
  now: number,
  eta: (rank: number) => number | undefined,
): Live["etas"] {
  const { stops } = shape;
  const start = departureOf(trip, { shape, along }, now);
  if (start) return [[stops[0].code, start]];
  const out = stops.flatMap((s, k): Live["etas"] => {
    const t = s.along < along ? undefined : eta(k);
    return t === undefined ? [] : [[s.code, t]];
  });
  const due = out.length ? trip.times.get(out[0][0]) : undefined;
  return !sure && due && out[0][1] - due.dep > TRIP_MATCH_MS ? [] : out;
}

/**
 * Course aux heures de nos prévisions. Un arrêt sans code (13 % des arrêts, et le hors-ville) prend le retard de ses voisins
 * connus. Les arrêts déjà passés sont retirés, ou gardés avec le retard du premier arrêt prévu (`past`). La course reste telle
 * quelle si aucun arrêt prévu n'est sur son chemin.
 */
export function withLive(
  run: Run,
  live: Live,
  codes: (string | null)[],
  now: number,
  past = false,
): Run {
  const known: { k: number; delay: number }[] = [];
  let k = 0;
  for (const [code, eta] of live.etas) {
    const found = run.stops.findIndex((s, i) => i >= k && codes[s] === code);
    if (found < 0) continue;
    known.push({ k: found, delay: eta - run.dep[found] });
    k = found + 1;
  }
  if (!known.length) return run;
  const arr: number[] = [], dep: number[] = [];
  let last = -Infinity, next = 0;
  for (let i = 0; i < run.stops.length; i++) {
    while (next < known.length && known[next].k < i) next++;
    const a = known[next - 1], b = known[next];
    const part = a && b ? (i - a.k) / (b.k - a.k) : 1;
    const delay = a && b
      ? a.delay + (b.delay - a.delay) * part
      : (a ?? b).delay;
    const at = run.dep[i] + delay;
    // Avant le premier arrêt prévu : passé si nous le connaissons (il serait prévu), sinon d'après son heure.
    const passed = !past && !a && b.k !== i &&
      (codes[run.stops[i]] !== null || at <= now);
    if (!passed) last = Math.max(last, at);
    arr.push(passed ? NaN : last);
    dep.push(passed ? NaN : last);
  }
  return { ...run, arr, dep, pupitre: live.pupitre };
}

/** Durées (ms) par les rues, calculées une fois. Un vélo comprend le temps de le prendre et de le rendre. */
export type Net = {
  foot: [number, number][][]; // arrêt -> [arrêt voisin, durée]
  docks: [number, number][][]; // station -> [arrêt voisin, durée]
  ride: number[][]; // station -> station, Infinity si trop loin
};
/** Un bout du trajet : [rang, durée à pied] des arrêts et stations à portée. */
export type Access = {
  stops: [number, number][];
  stations: [number, number][];
};
export type Problem = {
  runs: Run[];
  net: Net;
  from: Access;
  to: Access;
  walk: number | null; // d'un bout à l'autre à pied (ms), null si trop loin
  own: number | null; // et sur son vélo
  at: number;
  arriveBy: boolean;
  earliest?: number; // « arriver à » : aucun départ avant (l'heure qu'il est)
  bus: boolean;
  velo: boolean;
  pied: boolean;
  maxBuses: number;
  bikes: (station: number, t: number) => boolean; // reste-t-il un vélo ?
  places: (station: number, t: number) => boolean; // et une place ?
  wheelchair?: (Accessible | undefined)[]; // en fauteuil seulement : accès de chaque arrêt
  unverified?: (p: Place) => boolean; // et lieux d'où l'on ne sait pas si un fauteuil rejoint la rue
};

export type Place = { kind: "from" | "to" | "stop" | "station"; i: number };
export type Step =
  | { kind: "walk"; from: Place; to: Place; ms: number }
  | { kind: "own"; ms: number }
  | { kind: "bike"; from: number; to: number; ms: number }
  | { kind: "bus"; run: Run; i: number; j: number };
type Label = { t: number; walk: number; prev: Label | null; step?: Step };

/**
 * Le problème vu dans un sens. « Arriver à » est la même recherche dans un temps inversé : on part de l'arrivée, chaque
 * course roule à l'envers et les heures changent de signe.
 */
type Space = {
  runs: { run: Run; stops: number[]; arr: number[]; dep: number[] }[];
  from: Access;
  to: Access;
  net: Net;
  board: number; // marge avant de monter, et après être descendu (temps inversé : c'est là qu'on monte)
  alight: number;
  take: (station: number, t: number) => boolean;
  drop: (station: number, t: number) => boolean;
};
function spaceOf(p: Problem): Space {
  if (!p.arriveBy) {
    return {
      runs: p.runs.map((run) => ({ run, ...run })),
      from: p.from,
      to: p.to,
      net: p.net,
      board: BOARD_MS,
      alight: 0,
      take: p.bikes,
      drop: p.places,
    };
  }
  const back = (xs: number[]) => xs.map((x) => -x).reverse();
  return {
    runs: p.runs.map((run) => ({
      run,
      stops: run.stops.toReversed(),
      arr: back(run.dep),
      dep: back(run.arr),
    })),
    from: p.to,
    to: p.from,
    net: {
      ...p.net,
      ride: p.net.ride.map((_, a) => p.net.ride.map((row) => row[a])),
    },
    board: 0,
    alight: BOARD_MS,
    take: (s, t) => p.places(s, -t),
    drop: (s, t) => p.bikes(s, -t),
  };
}

const START: Place = { kind: "from", i: 0 }, GOAL: Place = { kind: "to", i: 0 };

/**
 * Façons d'atteindre l'arrivée en partant à `t0`, avec au plus `maxBuses` bus et un vélo Optymo. À chaque arrêt on garde la
 * meilleure : la plus tôt, une minute de marche comptant `effort` minutes de plus. Elle se cherche à part selon que le vélo
 * a déjà servi ou non. En fauteuil, ni montée ni descente à un arrêt non accessible ; `sure` écarte aussi les
 * accès inconnus et les marches non vérifiées, sauf celles des deux bouts du trajet, que rien n'évite.
 */
function search(
  sp: Space,
  runs: Space["runs"],
  t0: number,
  p: Problem,
  effort: number,
  banned?: string,
  sure = false,
): Label[] {
  const access = p.wheelchair;
  // Un lieu à l'arrêt même (0 ms) ne demande aucune marche.
  const avoid = (stop: number, ms: number) =>
    sure && ms > 0 && !!p.unverified?.({ kind: "stop", i: stop });
  const cost = (l: Label) => l.t + effort * l.walk;
  const ends: Label[] = [];
  const best = () => [new Map<number, number>(), new Map<number, number>()];
  const any = best(), off = best(); // coûts : au pied de l'arrêt, et en descendant d'un bus
  const beats = (
    costs: Map<number, number>[],
    b: number,
    s: number,
    c: number,
  ) => c < (costs[b].get(s) ?? Infinity) && c < (costs[0].get(s) ?? Infinity);
  const docked = new Map<number, number>(); // coût du vélo rendu à chaque station
  type Fresh = Map<number, Label>[];
  const reach = (into: Fresh, b: number, stop: number, l: Label) => {
    if (!beats(any, b, stop, cost(l))) return;
    any[b].set(stop, cost(l));
    into[b].set(stop, l);
  };
  const walk = (prev: Label, from: Place, to: Place, ms: number): Label => ({
    t: prev.t + ms,
    walk: prev.walk + ms,
    prev,
    step: { kind: "walk", from, to, ms },
  });
  const goal = new Map(sp.to.stops), goalDock = new Map(sp.to.stations);

  // Un vélo : à pied vers une station qui en a, puis vers toute station qui a une place.
  const cycle = (into: Fresh, starts: [Label, Place, [number, number][]][]) => {
    const taken = new Map<number, Label>(), dropped = new Map<number, Label>();
    for (const [l, place, stations] of starts) {
      for (const [a, ms] of stations) {
        const w = walk(l, place, { kind: "station", i: a }, ms);
        const old = taken.get(a);
        if ((!old || cost(w) < cost(old)) && sp.take(a, w.t)) taken.set(a, w);
      }
    }
    for (const [a, l] of taken) {
      sp.net.ride[a].forEach((ms, b) => {
        if (ms === Infinity) return;
        const step: Step = { kind: "bike", from: a, to: b, ms };
        const d: Label = { t: l.t + ms, walk: l.walk, prev: l, step };
        if (cost(d) < (docked.get(b) ?? Infinity) && sp.drop(b, d.t)) {
          docked.set(b, cost(d));
          dropped.set(b, d);
        }
      });
    }
    for (const [b, l] of dropped) {
      const place: Place = { kind: "station", i: b };
      const ms = goalDock.get(b);
      if (ms !== undefined) ends.push(walk(l, place, GOAL, ms));
      for (const [stop, ms] of sp.net.docks[b]) {
        reach(into, 1, stop, walk(l, place, { kind: "stop", i: stop }, ms));
      }
    }
  };
  const docksOf = new Map<number, [number, number][]>(); // arrêt -> stations voisines
  if (p.velo) {
    sp.net.docks.forEach((stops, station) => {
      for (const [stop, ms] of stops) {
        (docksOf.get(stop) ?? docksOf.set(stop, []).get(stop)!)
          .push([station, ms]);
      }
    });
  }

  const origin: Label = { t: t0, walk: 0, prev: null };
  let fresh: Fresh = [new Map(), new Map()];
  if (p.bus) {
    for (const [stop, ms] of sp.from.stops) {
      if (avoid(stop, ms)) continue;
      reach(fresh, 0, stop, walk(origin, START, { kind: "stop", i: stop }, ms));
    }
  }
  if (p.velo) cycle(fresh, [[origin, START, sp.from.stations]]);

  for (let round = 0; p.bus && round < p.maxBuses; round++) {
    const next: Fresh = [new Map(), new Map()];
    const downs: Fresh = [new Map(), new Map()];
    for (const b of [0, 1]) {
      if (!fresh[b].size) continue;
      for (const { run, stops, arr, dep } of runs) {
        if (run.trip.ligne === banned) continue;
        if (sure && !run.trip.accessible) continue;
        let on: Label | null = null, i = 0;
        for (let k = 0; k < stops.length; k++) {
          const stop = stops[k];
          if (access && (sure ? !access[stop] : access[stop] === false)) {
            continue;
          }
          if (on) { // NaN (arrêt passé) : comparaison fausse
            const t: number = arr[k] + sp.alight, c = t + effort * on.walk;
            if (beats(off, b, stop, c)) {
              off[b].set(stop, c);
              const step: Step = { kind: "bus", run, i, j: k };
              downs[b].set(stop, { t, walk: on.walk, prev: on, step });
            }
          }
          // Même course, donc même arrivée : on monte où l'on marche le moins, puis où l'on attend le plus.
          const l = fresh[b].get(stop);
          if (
            l && l.t + sp.board <= dep[k] &&
            (!on || l.walk < on.walk ||
              (l.walk === on.walk && dep[k] - l.t > dep[i] - on.t))
          ) [on, i] = [l, k];
        }
      }
      for (const [stop, l] of downs[b]) {
        const place: Place = { kind: "stop", i: stop };
        const ms = goal.get(stop);
        if (ms !== undefined && !avoid(stop, ms)) {
          ends.push(walk(l, place, GOAL, ms));
        }
        reach(next, b, stop, l);
        for (const [to, ms] of sp.net.foot[stop]) {
          if (avoid(stop, ms) || avoid(to, ms)) continue;
          reach(next, b, to, walk(l, place, { kind: "stop", i: to }, ms));
        }
      }
    }
    if (p.velo) {
      cycle(
        next,
        [...downs[0]].map((
          [stop, l],
        ) => [l, { kind: "stop", i: stop }, docksOf.get(stop) ?? []]),
      );
    }
    fresh = next;
  }
  return ends;
}

/** Étapes d'un résultat, du départ à l'arrivée quel que soit le sens de la recherche. */
function stepsOf(end: Label, arriveBy: boolean): Step[] {
  const out: Step[] = [];
  const flip = (p: Place): Place =>
    p.kind === "from" ? GOAL : p.kind === "to" ? START : p;
  for (let l: Label | null = end; l; l = l.prev) {
    const s = l.step;
    if (!s || (s.kind === "walk" && !s.ms)) continue; // on y est déjà
    if (!arriveBy) out.unshift(s);
    else if (s.kind === "walk") {
      out.push({ ...s, from: flip(s.to), to: flip(s.from) });
    } else if (s.kind === "bike") out.push({ ...s, from: s.to, to: s.from });
    else if (s.kind === "bus") {
      const last = s.run.stops.length - 1;
      out.push({ ...s, i: last - s.j, j: last - s.i });
    }
  }
  return out;
}

export type Timed = Step & {
  start: number;
  end: number;
  margin: number;
  tight: boolean;
};
export type Journey = {
  key: string; // mêmes courses et mêmes arrêts, donc stable d'une recherche à l'autre
  steps: Timed[];
  start: number;
  end: number;
  walk: number;
  bike: number;
  buses: number;
  tight: boolean;
  unsure: number; // en fauteuil : 1 si l'accès d'une course ou d'un arrêt est inconnu, 1 de plus si une marche n'est pas vérifiée
  lines: string;
};

const lengthOf = (s: Step) =>
  s.kind === "bus" ? s.run.arr[s.j] - s.run.dep[s.i] : s.ms;

const sum = (xs: Step[]) => xs.reduce((n, s) => n + lengthOf(s), 0);
/** Quand partir pour être au premier bus 2 min avant ; null sans bus. */
function beforeBus(steps: Step[]) {
  const first = steps.findIndex((s) => s.kind === "bus"), bus = steps[first];
  return bus?.kind === "bus"
    ? bus.run.dep[bus.i] - AHEAD_MS - sum(steps.slice(0, first))
    : null;
}

/**
 * Met un trajet à l'heure : on part le plus tard possible pour être au premier bus 2 min avant, puis on enchaîne. null si une
 * correspondance ne tient pas, ou si une station se vide ou se remplit d'ici là.
 */
function schedule(steps: Step[], p: Problem): Journey | null {
  const latest = beforeBus(steps) ??
    (p.arriveBy ? p.at - sum(steps) : p.at);
  // La station du premier vélo peut se vider entre-temps : partir tout de suite reste alors possible.
  const starts = p.arriveBy
    ? [Math.max(latest, p.earliest ?? -Infinity)]
    : [Math.max(latest, p.at), p.at];
  return starts.reduce<Journey | null>(
    (done, start) => done ?? timed(steps, start, p),
    null,
  );
}

/** `forced` : même si une correspondance (marge négative) ou un vélo manque. */
function timed(
  steps: Step[],
  start: number,
  p: Problem,
  forced = false,
): Journey | null {
  let t = start, last: Run | null = null;
  let unknown = false, unverified = false;
  const j: Journey = {
    key: "",
    steps: [],
    start,
    end: start,
    walk: 0,
    bike: 0,
    buses: 0,
    tight: false,
    unsure: 0,
    lines: "",
  };
  for (const s of steps) {
    let from = t, margin = 0, tight = false;
    if (s.kind === "bus") {
      from = s.run.dep[s.i];
      margin = from - t;
      if (margin < BOARD_MS && !forced) return null;
      tight = margin <
        (!last
          ? AHEAD_MS
          : last.pupitre && s.run.pupitre
          ? TIGHT_LIVE_MS
          : TIGHT_PLANNED_MS);
      last = s.run;
      j.buses++;
      j.tight ||= tight;
      unknown ||= !!p.wheelchair &&
        !(s.run.trip.accessible && p.wheelchair[s.run.stops[s.i]] &&
          p.wheelchair[s.run.stops[s.j]]);
      j.lines += `${s.run.trip.ligne}>`;
      j.key += `${s.run.trip.id}@${s.i}-${s.j}|`;
    } else if (s.kind === "walk") {
      j.walk += s.ms;
      unverified ||= !!p.unverified?.(s.from) || !!p.unverified?.(s.to);
    } else {
      j.bike += s.ms;
      j.lines += `${s.kind}>`;
      j.key += s.kind === "bike" ? `velo@${s.from}-${s.to}|` : "monvelo|";
      if (
        s.kind === "bike" && !forced &&
        !(p.bikes(s.from, from) && p.places(s.to, from + s.ms))
      ) return null;
    }
    t = from + lengthOf(s);
    j.steps.push({ ...s, start: from, end: t, margin, tight });
  }
  j.end = t;
  j.unsure = Number(unknown) + Number(unverified);
  j.key ||= "pied";
  return p.arriveBy && t > p.at && !forced ? null : j;
}

/** Empreinte courte (FNV-1a). */
function hash(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Noms des arrêts et codes des stations, à leur rang. */
export type Names = { stops: string[]; stations: string[] };
// Un nouvel horaire peut garder le numéro d'une course et changer ses arrêts : l'empreinte de leurs noms le montre.
const stopsCheck = ({ stops }: Run, i: number, j: number, names: Names) =>
  hash(`${names.stops[stops[i]]}|${names.stops[stops[j]]}`).slice(-4);
const ridesOf = (j: Journey, names: Names) =>
  j.steps.flatMap((s) =>
    s.kind === "bus"
      ? `${s.run.trip.id}.${s.i}.${s.j}.${stopsCheck(s.run, s.i, s.j, names)}`
      : s.kind === "bike"
      ? `velo.${names.stations[s.from]}.${names.stations[s.to]}`
      : s.kind === "own"
      ? "monvelo"
      : []
  );

/** Identifiant court, pour l'adresse de la page. La date en fait partie : le même bus passe tous les jours, et l'adresse s'envoie. */
export function idOf(j: Journey, names: Names) {
  const bus = j.steps.find((s) => s.kind === "bus");
  const day = bus?.kind === "bus"
    ? bus.run.midnight
    : new Date(j.start).toISOString().slice(0, 10);
  return hash([day, ...ridesOf(j, names)].join("~"));
}

/**
 * De quoi refaire ce trajet sans le chercher ni l'enregistrer, pour un lien partagé : son départ, puis ses courses, ses vélos et
 * leurs arrêts. Les marches s'en déduisent.
 */
export const keyOf = (j: Journey, names: Names) =>
  // En direct, l'heure a des fractions de ms.
  [Math.floor(j.start).toString(36), ...ridesOf(j, names)].join("~");
export const KEY_RE = /^[\da-z]{8}(~[\w.-]{1,60}){0,6}$/; // 5 bus et un vélo
export const keyStart = (key: string) => parseInt(key, 36);

/** Durée à pied entre deux lieux, null si la recherche n'y marche pas : un lien ne fait pas aller plus loin qu'elle. */
function walkOf(p: Problem, a: Place, b: Place): number | null {
  if (a.kind === "from" && b.kind === "to") return p.walk;
  const [list, i] = a.kind === "from"
    ? [b.kind === "stop" ? p.from.stops : p.from.stations, b.i]
    : b.kind === "to"
    ? [a.kind === "stop" ? p.to.stops : p.to.stations, a.i]
    : a.kind === "station"
    ? [b.kind === "stop" ? p.net.docks[a.i] : [], b.i]
    : b.kind === "station"
    ? [p.net.docks[b.i], a.i]
    : [p.net.foot[a.i], b.i];
  return list?.find(([k]) => k === i)?.[1] ?? null;
}

/**
 * Le trajet de `keyOf` aux heures de `p.runs`, même commencé, fini ou devenu impossible (correspondance ratée). null si une
 * course, un arrêt ou une station a changé, ou si la recherche n'aurait pas pu le proposer : mode, nombre de bus, un seul vélo,
 * accès en fauteuil.
 */
export function remake(key: string, p: Problem, names: Names): Journey | null {
  const steps: Step[] = [];
  let here = START;
  const go = (to: Place) => {
    if (here.kind === to.kind && here.i === to.i) return true; // même arrêt
    const ms = walkOf(p, here, to);
    if (ms) steps.push({ kind: "walk", from: here, to, ms });
    here = to;
    return ms !== null;
  };
  const rides = key.split("~").slice(1);
  const bike = rides.findIndex((r) => r.startsWith("velo."));
  const buses = rides.length - (bike < 0 ? 0 : 1);
  if (rides[0] === "monvelo") {
    if (rides.length > 1 || p.own === null) return null;
    steps.push({ kind: "own", ms: p.own });
    here = GOAL;
  } else if (buses > (p.bus ? p.maxBuses : 0) || (bike >= 0 && !p.velo)) {
    return null;
  } else {
    for (const [k, ride] of rides.entries()) {
      const [id, a, b, check] = ride.split(".");
      if (k === bike) {
        const from = names.stations.indexOf(a), to = names.stations.indexOf(b);
        const ms = p.net.ride[from]?.[to] ?? Infinity;
        if (ms === Infinity || !go({ kind: "station", i: from })) return null;
        steps.push({ kind: "bike", from, to, ms });
        here = { kind: "station", i: to };
        continue;
      }
      const run = p.runs.find((r) => r.trip.id === id);
      const i = Number(a), j = Number(b);
      if (!run || !(i < j) || stopsCheck(run, i, j, names) !== check) {
        return null;
      }
      const on = run.stops[i], off = run.stops[j];
      if (
        p.wheelchair &&
        [run.trip.accessible, p.wheelchair[on], p.wheelchair[off]]
          .includes(false)
      ) return null;
      if (!go({ kind: "stop", i: on })) return null;
      steps.push({ kind: "bus", run, i, j });
      here = { kind: "stop", i: off };
    }
  }
  if (here !== GOAL && !go(GOAL)) return null;
  const at = keyStart(key), free = { ...p, at, arriveBy: false };
  // Vélo puis bus : l'expéditeur a pu lire de partir tout de suite, avant que la station se vide. Son heure reste tant que le
  // bus n'est pas raté.
  const any = () => true;
  return (bike === 0 && buses
    ? timed(steps, at, { ...free, bikes: any, places: any })
    : null) ??
    schedule(steps, free) ??
    timed(steps, beforeBus(steps) ?? at, p, true);
}

const doubt = (j: Journey) => j.unsure * UNSURE_MS;
/**
 * Pour choisir les trajets à garder (ms) : arriver tôt, ou partir tard ; puis durer peu, marcher peu, changer peu, sans
 * correspondance serrée. `beaten` compte sur ces poids : celui qui en écarte un autre doit passer avant lui.
 */
const scoreOf = (j: Journey, p: Problem) =>
  (p.arriveBy ? -j.start : j.end) + 0.2 * (j.end - j.start) + 0.5 * j.walk +
  5 * MIN * j.buses + (j.tight ? 3 * MIN : 0) + doubt(j);

const rides = (j: Journey) => j.buses + (j.bike ? 1 : 0);
/**
 * Ordre d'affichage (ms) : marcher y coûte trois fois plus, et prendre un vélo Optymo autant qu'un bus. Réglé sur la première
 * proposition de Google Maps (26 trajets, le 25/12/2026), stable de 1,25 à 1,75 fois la marche. Rien de mesuré en fauteuil.
 */
const rankOf = (j: Journey, p: Problem) =>
  scoreOf(j, p) + (p.wheelchair ? 0 : j.walk) +
  (j.lines.includes("bike") ? 5 * MIN : 0);
/**
 * `b` rend `a` inutile : ni plus tard, ni plus long, ni plus fatigant, sans demander un vélo que `a` n'utilise pas. Chaque
 * bus ou vélo de plus doit épargner une minute de trajet ou 5 min de marche : monter pour un arrêt, ou dépasser l'arrivée
 * pour revenir, n'aide pas. Marcher une minute de plus se justifie dès 10 min gagnées. Avec les mêmes lignes, à une minute
 * d'arrivée (« arriver à » : de départ), trois de l'autre bout et deux de marche près : la même course prise un arrêt plus
 * loin n'est pas une autre proposition. Pédaler plus longtemps ne compte pas si cela épargne autant de marche : rendre le vélo
 * tôt pour finir à pied n'aide pas. En fauteuil, un trajet à l'accès incertain n'en écarte pas un sûr.
 */
function beaten(a: Journey, b: Journey, arriveBy: boolean) {
  const same = a.lines === b.lines, more = rides(a) - rides(b);
  const slack = same || more > 0 ? MIN : 0, other = same ? 3 * MIN : slack;
  const gained = a.end - a.start - (b.end - b.start);
  const effort = 5 * MIN * more + (same ? 2 * MIN : 0) +
    Math.max(0, gained) / 10;
  // Sans bus, `b` peut partir quand on veut : seule sa durée compte.
  const inTime = b.buses
    ? b.start >= a.start - (arriveBy ? slack : other) &&
      b.end <= a.end + (arriveBy ? other : slack)
    : b.end - b.start <= a.end - a.start;
  return inTime && b.buses <= a.buses && !b.lines.includes("own") &&
    (!b.bike || a.bike > 0) && b.walk <= a.walk + effort &&
    b.bike <= a.bike + effort + Math.max(0, a.walk - b.walk) &&
    (!b.tight || a.tight) && b.unsure <= a.unsure;
}

/** Trajets proposés, le meilleur d'abord (`rankOf`). */
export function findJourneys(p: Problem): Journey[] {
  const sp = spaceOf(p), found = new Map<string, Journey>();
  const t0 = p.arriveBy ? -p.at : p.at;
  /** Dernier moment (dans le sens de la recherche) où partir pour ce trajet. */
  const limit = (j: Journey) => {
    const steps = p.arriveBy ? j.steps.toReversed() : j.steps;
    const k = steps.findIndex((s) => s.kind === "bus");
    const walk = steps.slice(0, k).reduce((n, s) => n + lengthOf(s), 0);
    return (p.arriveBy ? -steps[k].end : steps[k].start - BOARD_MS) - walk;
  };
  const onFoot = p.walk === null
    ? null
    : schedule([{ kind: "walk", from: START, to: GOAL, ms: p.walk }], p);
  /** Trajets utiles parmi ceux trouvés, le meilleur d'abord. Marcher de bout en bout écarte un bus inutile, demandé ou non. */
  const useful = () => {
    const kept: Journey[] = [];
    const byScore = [...found.values()]
      .map((j) => ({ j, score: scoreOf(j, p) }))
      .sort((a, b) => a.score - b.score || a.j.key.localeCompare(b.j.key));
    for (const { j } of byScore) {
      if (onFoot && j.buses && beaten(j, onFoot, p.arriveBy)) continue;
      if (!kept.some((k) => beaten(j, k, p.arriveBy))) kept.push(j);
    }
    return kept;
  };
  const add = (steps: Step[]) => {
    const j = schedule(steps, p);
    if (j && !found.has(j.key)) found.set(j.key, j);
    return j ?? [];
  };
  const explore = (t: number, banned?: string) => {
    const soon = sp.runs.filter(({ arr, dep }) =>
      !(arr.at(-1)! < t || dep[0] > t + REACH_MS)
    );
    const go = (runs: Space["runs"]) =>
      (p.wheelchair ? [false, true] : [false]).flatMap((sure) =>
        [0, 1].flatMap((effort) => search(sp, runs, t, p, effort, banned, sure))
      )
        .flatMap((end) => add(stepsOf(end, p.arriveBy)))
        .filter((j) => j.buses);
    const js = go(soon);
    return js.length || !p.bus || banned ? js : go(sp.runs);
  };

  if (p.own !== null) add([{ kind: "own", ms: p.own }]);
  // Départs successifs : tous jusqu'à `t`. Une recherche trouve aussi des départs plus tardifs, par d'autres arrêts : ils ne
  // comptent qu'une fois leur heure atteinte, sinon il manquerait des bus entre deux propositions.
  const reached = () => useful().filter((j) => j.buses && limit(j) < t);
  let t = t0, lines = new Set<string>();
  while (
    t <= t0 + WINDOW_MS ||
    (t < Infinity &&
      reached().length < (t <= t0 + MAX_WAIT_MS ? ENOUGH : 1))
  ) {
    const js = explore(t);
    if (t === t0) {
      lines = new Set(
        js.flatMap((j) =>
          j.steps.flatMap((s) => s.kind === "bus" ? s.run.trip.ligne : [])
        ),
      );
    }
    t = js.length
      ? Math.max(Math.min(...js.map(limit)) + 1, t + STEP_MS)
      : Infinity;
  }
  // Sans chaque ligne tour à tour : d'autres chemins, un peu moins bons, que la recherche écarte sinon.
  for (const ligne of [...lines].slice(0, MAX_BANS)) explore(t0, ligne);

  let kept = useful().filter((j) => !j.buses || limit(j) < t);
  const brief = kept.filter((j) =>
    j.steps.every((s, k) => k === 0 || s.margin <= LONG_MS)
  );
  if (brief.some((j) => j.buses)) kept = brief;
  // Tout près, aucun bus n'aide : on dit quand même comment y aller.
  if (onFoot && (p.pied || !kept.length)) kept.push(onFoot);
  // D'abord le meilleur de chaque mode, puis de chaque suite de lignes, puis les autres.
  const chosen = new Set<Journey>();
  const modes = (j: Journey) =>
    [...new Set(j.steps.map((s) => s.kind))].sort().join();
  for (const kind of [modes, (j: Journey) => j.lines, (j: Journey) => j.key]) {
    const seen = new Set([...chosen].map(kind));
    for (const j of kept) {
      if (chosen.size >= MAX_TRIPS || seen.has(kind(j))) continue;
      seen.add(kind(j));
      chosen.add(j);
    }
  }
  // Après la marche : un bus qui part quand on serait déjà arrivé à pied.
  const late = (j: Journey) =>
    !!onFoot && onFoot.unsure <= j.unsure &&
    (p.arriveBy ? j.end <= onFoot.start : j.start >= onFoot.end);
  return [...chosen]
    .map((j) => ({ j, late: Number(late(j)), rank: rankOf(j, p) }))
    .sort((a, b) =>
      a.late - b.late || a.rank - b.rank || a.j.key.localeCompare(b.j.key)
    )
    .map(({ j }) => j);
}

/** Le bus suivant qui va du même arrêt au même arrêt, si on rate la course `s`. */
export function nextRun(runs: Run[], s: Extract<Step, { kind: "bus" }>) {
  const from = s.run.stops[s.i], to = s.run.stops[s.j];
  let best: { run: Run; at: number } | null = null;
  for (const run of runs) {
    if (run === s.run) continue;
    const i = run.stops.indexOf(from);
    if (i < 0 || run.stops.indexOf(to, i + 1) < 0) continue;
    const at = run.dep[i];
    if (at > s.run.dep[s.i] && (!best || at < best.at)) best = { run, at };
  }
  return best;
}
