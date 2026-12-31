import type { FeedReads } from "./collector.ts";
import type { Db } from "./db.ts";
import {
  type ActiveDepart,
  type Depart,
  type DepartBus as Bus,
  type DepartRequest,
  sameDepart,
} from "../shared/depart.ts";
import { MAX_TRANSFERS } from "../shared/trips.ts";
import { type Live, runOf, withLive } from "./journeys.ts";
import { type Message, notify } from "./notifications.ts";
import { type GtfsTrip, serviceDays, type Timetable } from "./timetable.ts";

// Alertes de départ : « Préparez-vous », « Partez maintenant », puis bus retardé ou trajet qui ne tient plus. Une par trajet et
// par appareil, sans compte. On ne garde que des courses, des arrêts et des durées, jusqu'à la fin du trajet.

const MIN = 60_000;
const MARGIN_MS = 2 * MIN; // à l'arrêt avant le bus, comme pour les trajets proposés (AHEAD_MS de journeys.ts)
// Un bus en retard en rattrape une partie : 1 min de son retard ne compte pas par 10 min de chemin. Rejoué les 22 et 23/12/2026 :
// avec JUMP_MS, 1,3 et 1,6 % de bus ratés au lieu de 3,9 et 4,5 %, pour 0,3 min d'attente de plus.
const CATCH_UP = 0.1;
const PREPARE_MS = 10 * MIN;
const LATE_MS = 5 * MIN; // retard ajouté depuis la dernière heure annoncée qui mérite une alerte
const MISSED_MS = MIN; // manque de temps à partir duquel un bus est dit raté : nos prévisions bougent de cela sans cesse
const NEAR_MS = 60 * MIN; // avant cela, une alerte n'est pas examinée : aucun bus n'a une telle avance
const HOLD_MS = 5 * MIN; // bus perdu de vue : sa dernière prévision sert encore, plus juste que l'horaire
// Nos prévisions sautent parfois de 10 à 50 min le temps d'un ou deux relevés : un saut ne compte que s'il dure.
const JUMP_MS = 3 * MIN;
const CONFIRM_MS = 2 * MIN;
const STALE_MS = 3 * MIN; // flux des bus non lu depuis : plus de direct, comme MAX_GAP_MS de collector.ts
const EARLY_MS = 5 * MIN; // aucun bus n'a une telle avance : c'est un autre, pris pour celui-ci
const LOST_MS = 15 * MIN; // après l'heure d'un bus jamais vu, plus rien à en dire
const MOVED_MS = 10 * MIN; // une course renumérotée ou décalée par un nouvel horaire reste la même jusque-là
const BIKES_STALE_MS = 10 * MIN; // comme /api/bikes : un relevé plus vieux ne dit plus rien
const KEPT_MS = 5 * MIN; // après la fin : le temps que la dernière notification parte
const START_MS = 3 * MIN; // au démarrage, attente de la première lecture des bus et des horaires (60 s si leur site ne répond pas)

const MAX_ALERTS = 10; // par appareil
const MAX_WAY_MS = 2 * 60 * MIN; // d'un bout à l'autre d'un tronçon, à pied ou à vélo
const MAX_AHEAD_MS = 31 * 24 * 60 * MIN;

/** `note` : à ajouter aux deux alertes de départ. `dock` : station où prendre un vélo avant tout bus. */
export type Plan = Depart & {
  buses: Bus[];
  note?: string;
  dock?: { code: string; nom: string };
};
export type State = {
  prepared: boolean;
  left: number | null; // quand « Partez maintenant » a été envoyé
  announced: number | null; // dernière heure de passage annoncée du premier bus, par le site puis par nous
  lates: number;
  warned: boolean; // trajet dit compromis
  dry?: boolean; // station vide au dernier relevé avant le départ ; à part de `warned`, qui ferait taire les alertes de bus raté
  over: number | null;
};

const tripsOf = new WeakMap<Timetable, Map<string, GtfsTrip>>();
function courses(tt: Timetable) {
  let all = tripsOf.get(tt);
  if (!all) {
    const trips = [...tt.trips.values(), ...tt.blocks].flat();
    tripsOf.set(tt, all = new Map(trips.map((x) => [x.id, x])));
  }
  return all;
}
const runsOn = (tt: Timetable, trip: GtfsTrip, midnight: number) =>
  serviceDays(tt, midnight + 12 * 60 * MIN).some((d) =>
    d.midnight === midnight && d.services.has(trip.service)
  );

function busOf(
  tt: Timetable,
  trip: GtfsTrip,
  { midnight, on, off, gap }: DepartRequest["buses"][number],
): Bus | null {
  const run = runOf(trip, midnight);
  const [from, to] = [on, off].map((i) => tt.stops[run.stops[i]]);
  if (!from || !to || on >= off || !runsOn(tt, trip, midnight)) return null;
  return {
    id: trip.id,
    midnight,
    on,
    off,
    gap,
    ligne: trip.ligne,
    course: trip.course,
    from: from.nom,
    to: to.nom,
    code: from.code,
    dep: run.dep[on],
    arr: run.arr[off],
  };
}

/** Le même bus dans l'horaire actuel : sa course, sinon la plus proche de la ligne entre ces deux arrêts. null s'il n'y est plus. */
function find(tt: Timetable, bus: Bus): Bus | null {
  const gap = (b: Bus | null) =>
    b && b.ligne === bus.ligne && b.from === bus.from && b.to === bus.to &&
      Math.abs(b.dep - bus.dep) <= MOVED_MS
      ? Math.abs(b.dep - bus.dep)
      : Infinity;
  const trips = courses(tt), trip = trips.get(bus.id);
  const same = trip ? busOf(tt, trip, bus) : null;
  if (gap(same) < Infinity) return same;
  let best: Bus | null = null;
  for (const x of trips.values()) {
    if (x.ligne !== bus.ligne) continue;
    const { stops, dep } = runOf(x, bus.midnight);
    const names = stops.map((s) => tt.stops[s].nom);
    const on = names.indexOf(bus.from), off = names.indexOf(bus.to, on + 1);
    // L'heure d'abord : savoir si la course roule ce jour-là coûte bien plus.
    if (on < 0 || off < 0 || Math.abs(dep[on] - bus.dep) > MOVED_MS) continue;
    const b = busOf(tt, x, { ...bus, on, off });
    if (gap(b) < gap(best)) best = b;
  }
  return best;
}
const found = new WeakMap<Timetable, Map<string, Bus | null>>();
/** `find`, une fois par horaire. */
function current(tt: Timetable, bus: Bus): Bus | null {
  let known = found.get(tt);
  if (!known) found.set(tt, known = new Map());
  const key = JSON.stringify(bus);
  let now = known.get(key);
  if (now === undefined) known.set(key, now = find(tt, bus));
  return now;
}

const isWay = (x: unknown) =>
  Number.isInteger(x) && (x as number) >= 0 && (x as number) <= MAX_WAY_MS;
/**
 * Départ demandé par le site, vérifié sur l'horaire officiel : seules ses durées de marche et de vélo sont crues, dans des
 * bornes. null s'il est invalide. `db` : pour reconnaître la station de vélos ; inconnue, elle n'est pas surveillée.
 */
export function planOf(
  tt: Timetable,
  body: unknown,
  now: number,
  db: Db | null = null,
): Plan | null {
  const { trip, start, lead, follows, buses, dock } = (body ?? {}) as Partial<
    DepartRequest
  >;
  const leave = typeof start === "string" ? Date.parse(start) : NaN;
  if (
    typeof trip !== "string" || !/^[0-9a-z]{1,7}$/.test(trip) ||
    !(leave <= now + MAX_AHEAD_MS) || new Date(leave).toISOString() !== start ||
    !isWay(lead) || typeof follows !== "boolean" || !Array.isArray(buses) ||
    buses.length > MAX_TRANSFERS + 1 || (follows && !buses.length)
  ) return null;
  const out: Bus[] = [];
  for (const b of buses) {
    if (
      typeof b?.id !== "string" || ![b.midnight, b.on, b.off].every(
        Number.isInteger,
      ) || !isWay(b.gap) || Math.abs(b.midnight - leave) > 3 * 24 * 60 * MIN
    ) return null;
    const known = courses(tt).get(b.id);
    const bus = known && busOf(tt, known, b);
    if (!bus || (out.length && bus.dep <= out.at(-1)!.dep)) return null;
    out.push(bus);
  }
  // Un bus peut avoir du retard, et l'on peut partir tôt vers une station de vélos qui se vide : pas l'inverse.
  const slack = out.length ? out[0].dep - leave - lead! : 0;
  if (slack < -NEAR_MS || (follows && slack > NEAR_MS)) return null;
  const station = db && typeof dock === "string"
    ? db.prepare("SELECT code, nom FROM bike_stations WHERE code = ?").get(dock)
    : undefined;
  return {
    trip,
    start: start!,
    lead: lead!,
    follows,
    buses: out,
    ...(station && { dock: station as Plan["dock"] }),
  };
}

type Row = {
  id: number;
  device_id: number;
  plan: string;
  state: string;
  repeat_id: number | null;
};
const rowsOf = (db: Db, device: number) =>
  (db.prepare("SELECT * FROM depart_alerts WHERE device_id = ? ORDER BY start")
    .all(device) as Row[]).map((r) => ({
      id: r.id,
      repeat_id: r.repeat_id,
      plan: JSON.parse(r.plan) as Plan,
      state: JSON.parse(r.state) as State,
    }));

const forget = (db: Db, id: number) =>
  db.prepare("DELETE FROM depart_alerts WHERE id = ?").run(id);

/** Les alertes actives d'un appareil. */
export const listDeparts = (
  db: Db,
  device: number,
  tt: Timetable | null,
): ActiveDepart[] =>
  rowsOf(db, device).filter((r) => r.state.over === null)
    .map(({ id, plan, repeat_id }) => ({
      ...plan,
      id,
      repeat: repeat_id !== null,
      buses: plan.buses.map((b) => tt && current(tt, b) || b),
    }));

export function removeDepart(db: Db, device: number, id: unknown) {
  if (rowsOf(db, device).some((r) => r.id === id)) {
    forget(db, id as number);
  }
}

/**
 * Active une alerte et rend son numéro. À la main : à la place de la même s'il y en a une, null si l'appareil en a déjà trop.
 * Pour le trajet régulier `repeat` : null si l'appareil a déjà la même. `seen` : passage du premier bus que montrait le site.
 */
export function addDepart(
  db: Db,
  device: number,
  plan: Plan,
  now: number,
  tt: Timetable | null = null,
  seen?: unknown,
  repeat: number | null = null,
): number | null {
  for (const a of listDeparts(db, device, tt)) {
    if (!sameDepart(a, plan)) continue;
    if (repeat !== null) return null;
    removeDepart(db, device, a.id);
  }
  const manual = rowsOf(db, device)
    .filter((r) => r.repeat_id === null && r.state.over === null);
  if (repeat === null && manual.length >= MAX_ALERTS) return null;
  const shown = typeof seen === "string" ? Date.parse(seen) : NaN;
  const state: State = {
    prepared: Date.parse(plan.start) - now < PREPARE_MS, // trop tard pour « Préparez-vous »
    left: null,
    announced: Math.abs(shown - plan.buses[0]?.dep) <= NEAR_MS ? shown : null,
    lates: 0,
    warned: false,
    over: null,
  };
  return Number(
    db.prepare(
      "INSERT INTO depart_alerts (device_id, start, plan, state, repeat_id) VALUES (?, ?, ?, ?, ?)",
    ).run(
      device,
      plan.start,
      JSON.stringify(plan),
      JSON.stringify(state),
      repeat,
    ).lastInsertRowid,
  );
}

/**
 * Un bus du trajet à cet instant. NaN : déjà passé à cet arrêt. `live` : d'après nos prévisions, sinon l'horaire. `stale` : nos
 * relevés sont en panne. `unsure` : la prévision vient de sauter, ou d'apparaître loin de l'horaire. `gone` : la course n'est
 * plus à l'horaire.
 */
type Seen = {
  bus: Bus;
  dep: number;
  arr: number;
  live: boolean;
  stale?: boolean;
  unsure?: boolean;
  gone?: boolean;
};
type Notice = Pick<Message, "title" | "body" | "expiresAt"> & {
  kind: string;
  code: string | null; // arrêt à ouvrir
  dock?: string; // ou station de vélos
};

export const hour = (t: number) =>
  new Date(t).toLocaleTimeString("fr-FR", {
    timeZone: "Europe/Paris",
    hour: "2-digit",
    minute: "2-digit",
  });
const minutes = (ms: number) => `${Math.max(1, Math.round(ms / MIN))} min`;
const sourceOf = ({ live, stale }: Seen) =>
  live
    ? "Heure prévue en direct."
    : stale
    ? "Horaire officiel : notre suivi en direct est en panne."
    : "Horaire officiel : nous ne voyons pas ce bus en direct.";

/** Ce qu'il faut dire maintenant d'un départ ; met `s` à jour. `bikes` : vélos à la station du départ, null sans relevé récent. */
function step(
  plan: Plan,
  s: State,
  seen: Seen[],
  now: number,
  bikes: number | null,
): Notice[] {
  const out: Notice[] = [];
  const say = (
    kind: string,
    title: string,
    body: string,
    expiresAt: number,
    { bus }: Partial<Seen> = seen[0] ?? {},
  ) =>
    out.push({
      kind,
      title,
      body,
      expiresAt: Math.max(expiresAt, now + MIN),
      code: bus?.code ?? null,
    });
  const warn = (title: string, body: string, x: Seen, from = x) => {
    if (x.unsure || from.unsure) return;
    if (!s.warned) say("rate", title, body, now + KEPT_MS, x);
    s.warned = true;
  };
  const { lead } = plan, first = seen.at(0), last = seen.at(-1);
  const leave = first && plan.follows
    ? Math.min(
      first.dep,
      Math.max(first.bus.dep, first.dep - CATCH_UP * lead),
    ) -
      lead - MARGIN_MS
    : Date.parse(plan.start);

  // Bus passé, ou jamais vu longtemps après son heure (redémarrage après une panne) : plus rien à annoncer.
  const known = Math.max(first?.bus.dep ?? 0, s.announced ?? 0);
  const ended = (x: Seen) =>
    x.unsure
      ? false
      : x.live
      ? isNaN(x.dep) || now > x.dep + MARGIN_MS
      : now > (x === first ? known : x.bus.dep) + LOST_MS;
  if (last ? ended(last) : now > leave + KEPT_MS) s.over = now;

  const { dock } = plan;
  const soon = now >= leave - PREPARE_MS && now < leave && s.left === null;
  const was = s.dry;
  // Un vélo rendu entre-temps : le trajet tient de nouveau. Vidée encore, la même clé ne sera pas envoyée deux fois.
  if (dock && soon && bikes !== null) s.dry = bikes === 0;
  if (dock && s.dry && !was) {
    out.push({
      kind: "sansvelo",
      title: `Plus de vélo à ${dock.nom}`,
      body:
        "La station où commence votre trajet est vide. Touchez pour voir les stations proches.",
      expiresAt: leave + KEPT_MS,
      code: null,
      dock: dock.code,
    });
  }
  const stock = !dock || bikes === null
    ? ""
    : bikes
    ? ` ${bikes} vélo${bikes > 1 ? "s" : ""} à ${dock.nom}.`
    : ` Plus de vélo à ${dock.nom}.`;

  if (!first) {
    if (s.left === null && now >= leave && s.over === null) {
      s.left = now;
      say(
        "partez",
        "Partez maintenant",
        `C'est l'heure de partir pour votre trajet.${stock}`,
        leave + KEPT_MS,
      );
    } else if (!s.prepared && now >= leave - PREPARE_MS && now < leave) {
      s.prepared = true;
      say(
        "preparez",
        `Préparez-vous : départ dans ${minutes(leave - now)}`,
        `Partez à ${hour(leave)} pour votre trajet.`,
        leave,
      );
    }
    return out;
  }

  const { bus, dep } = first;
  const ligne = `Ligne ${bus.ligne} vers ${bus.course}`;
  const early = !isNaN(dep) && now < leave - PREPARE_MS && !s.prepared;
  const lost = seen.find((x) => x.gone);
  if (lost && !early) {
    const { bus } = lost, title = "Votre trajet a changé";
    const body = `La ligne ${bus.ligne} de ${
      hour(bus.dep)
    } à ${bus.from} n'est plus dans les horaires officiels. Touchez pour voir les prochains bus.`;
    if (lost === first) {
      // Plus rien ne suivra : toujours le dire.
      say("perdu", title, body, now + KEPT_MS);
      s.warned = true;
      s.over = now;
    } else warn(title, body, lost);
  }
  if (early || first.gone) return out;

  // Le premier bus : l'aura-t-on en partant maintenant, ou depuis qu'on est parti ?
  const there = (s.left ?? Math.max(now, leave || now)) + lead;
  if (isNaN(dep)) {
    if (there > now && now < known + LOST_MS) {
      warn(
        "Vous risquez de rater votre bus",
        `D'après notre suivi, la ligne ${bus.ligne} vient de passer à ${bus.from}. Touchez pour voir les suivants.`,
        first,
      );
    }
  } else if (there > dep + MISSED_MS && (first.live || s.left === null)) {
    if (first.live || now <= dep + LOST_MS) {
      warn(
        "Vous risquez de rater votre bus",
        `${ligne} à ${hour(dep)}, arrêt ${bus.from}. ${
          sourceOf(first)
        } Touchez pour voir les suivants.`,
        first,
      );
    }
  } else if (
    // Heure peu sûre : la moitié de la marge laisse le temps à la plupart des sauts de finir.
    s.left === null &&
    now >= leave + (first.unsure && plan.follows ? MARGIN_MS / 2 : 0)
  ) {
    s.left = now;
    s.announced = dep;
    say(
      "partez",
      "Partez maintenant",
      `${ligne} à ${hour(dep)}, arrêt ${bus.from}${
        lead >= MIN / 2 ? `, à ${minutes(lead)} de chemin` : ""
      }. ${sourceOf(first)}${stock}`,
      plan.follows ? dep - lead + MISSED_MS : leave + KEPT_MS,
    );
  } else if (first.unsure) {
    // Attendre de savoir.
  } else if (s.left === null && !s.prepared) {
    s.prepared = true;
    s.announced = dep;
    say(
      "preparez",
      `Préparez-vous : départ dans ${minutes(leave - now)}`,
      `Partez à ${hour(leave)}. ${ligne} à ${hour(dep)}, arrêt ${bus.from}. ${
        sourceOf(first)
      }`,
      leave,
    );
  } else if (
    first.live && s.announced !== null && dep - s.announced >= LATE_MS
  ) {
    const before = s.announced;
    s.announced = dep;
    say(
      `retard${++s.lates}`,
      `Ligne ${bus.ligne} : ${hour(dep)} au lieu de ${hour(before)}`,
      `Votre bus vers ${bus.course} aura du retard à l'arrêt ${bus.from}. ${
        s.left === null && plan.follows
          ? `Partez vers ${hour(leave)}, nous vous préviendrons.`
          : sourceOf(first)
      }`,
      dep,
    );
  }

  // Les correspondances. Sans direct pour le bus d'arrivée, l'horaire tient toujours ; pour l'autre, on ne sait que s'il devait tenir.
  for (let k = 1; k < seen.length; k++) {
    const a = seen[k - 1], b = seen[k];
    if (!a.live || isNaN(a.arr) || a.arr < now || b.gone) continue;
    if (!b.live && a.bus.arr + b.bus.gap > b.bus.dep) continue;
    const at = a.arr + b.bus.gap;
    if (isNaN(b.dep) || at > b.dep + MISSED_MS) {
      warn(
        "Vous risquez de rater votre correspondance",
        `La ligne ${a.bus.ligne} est prévue à ${hour(a.arr)} à ${a.bus.to}, ${
          isNaN(b.dep)
            ? `et la ligne ${b.bus.ligne} vient de passer`
            : `trop tard pour la ligne ${b.bus.ligne} de ${hour(b.dep)}`
        }. Touchez pour voir les bus suivants.`,
        b,
        a,
      );
    }
  }
  return out;
}

/** Rend la fonction qui examine les alertes proches, à appeler toutes les 15 s. */
export function createDepartWatch(db: Db, started = Date.now()) {
  const near = db.prepare("SELECT * FROM depart_alerts WHERE start < ?");
  const save = db.prepare(
    "UPDATE depart_alerts SET plan = ?, state = ? WHERE id = ?",
  );
  const lastBikes = db.prepare(
    "SELECT available FROM bike_status WHERE station_code = ? AND fetched_at > ? ORDER BY fetched_at DESC LIMIT 1",
  );
  // Dernières prévisions des bus suivis : un relevé manquant ne doit pas ramener d'un coup à l'horaire. `sure` : la dernière
  // crue ; `jump` : depuis quand les nouvelles s'en écartent trop pour l'être tout de suite ; `used` : celle qui sert.
  type Times = Pick<Seen, "dep" | "arr" | "live">;
  type Held = { at: number; sure: Times; jump: number | null; used: Times };
  const held = new Map<string, Held>();
  // Passer (NaN) n'est un saut que si le bus était attendu bien plus tard.
  const far = (before: number, after: number, now: number) =>
    !isNaN(before) && Math.abs((isNaN(after) ? now : after) - before) > JUMP_MS;

  return (
    tt: Timetable | null,
    liveTrips: () => Live[],
    reads: Record<"urb" | "sub", FeedReads>,
    now = Date.now(),
  ) => {
    if ((!tt || !reads.urb.last) && now - started < START_MS) return;
    const rows = near.all(new Date(now + NEAR_MS).toISOString()) as Row[];
    if (!rows.length) return;
    const live = new Map(liveTrips().map((l) => [`${l.id}|${l.midnight}`, l]));
    const codes = tt?.stops.map((x) => x.code) ?? [];
    for (const [key, h] of held) if (now - h.at > HOLD_MS) held.delete(key);

    const see = (old: Bus): Seen => {
      const bus = tt ? current(tt, old) : old;
      if (!bus) {
        return {
          bus: old,
          dep: old.dep,
          arr: old.arr,
          live: false,
          gone: true,
        };
      }
      const trip = tt && courses(tt).get(bus.id)!;
      const read = reads[trip?.shape_id.startsWith("SN") ? "sub" : "urb"];
      const stale = !tt || now - read.last > STALE_MS;
      const run = `${bus.id}|${bus.midnight}`, l = live.get(run);
      const key = `${run}|${bus.on}|${bus.off}`;
      if (trip && l && !stale) {
        const r = withLive(runOf(trip, bus.midnight), l, codes, now);
        const dep = r.dep[bus.on], passes = isNaN(dep) ? now : dep;
        if (r.pupitre && passes >= bus.dep - EARLY_MS) {
          const seen = { dep, arr: r.arr[bus.off], live: true };
          const h = held.get(key);
          const sure = h?.sure ?? { dep: bus.dep, arr: bus.arr, live: false };
          const jump = far(sure.dep, dep, now) || far(sure.arr, seen.arr, now)
            ? h?.jump ?? now
            : null;
          const ok = jump === null || now - jump >= CONFIRM_MS;
          // En attendant, la plus proche des deux heures : partir trop tôt vaut mieux que trop tard. Mais un bus vu pour la
          // première fois en dit plus que l'horaire.
          const better = ok || dep < sure.dep || (!sure.live && !isNaN(dep));
          held.set(key, {
            at: now,
            sure: ok ? seen : sure,
            jump: ok ? null : jump,
            used: better ? seen : sure,
          });
        }
      }
      const h = stale ? undefined : held.get(key);
      return h
        ? { bus, ...h.used, unsure: h.jump !== null }
        : { bus, dep: bus.dep, arr: bus.arr, live: false, stale };
    };

    for (const row of rows) {
      try {
        const plan: Plan = JSON.parse(row.plan),
          s: State = JSON.parse(row.state);
        if (s.over !== null) {
          if (now > s.over + KEPT_MS) forget(db, row.id);
          continue;
        }
        const seen = plan.buses.map(see);
        const bikes = plan.dock && lastBikes.get(
          plan.dock.code,
          new Date(now - BIKES_STALE_MS).toISOString(),
        ) as { available: number } | undefined;
        const notices = step(plan, s, seen, now, bikes?.available ?? null);
        // En file avant d'enregistrer : après un arrêt entre les deux, la même clé ne repart pas.
        for (const { kind, code, dock, ...n } of notices) {
          notify(db, { device: row.device_id }, {
            ...n,
            body: plan.note && /^p(reparez|artez)$/.test(kind)
              ? `${n.body} ${plan.note}`
              : n.body,
            key: `depart|${row.id}|${kind}`,
            url: dock
              ? `#/carte/velo/${encodeURIComponent(dock)}`
              : code
              ? `#/carte/arret/${encodeURIComponent(code)}`
              : "#/carte",
            tag: `depart-${row.id}${
              kind === "rate" || kind === "sansvelo" ? "-rate" : ""
            }`,
            urgency: "high",
          }, now);
        }
        const next = [
          JSON.stringify({ ...plan, buses: seen.map((x) => x.bus) }),
          JSON.stringify(s),
        ];
        if (next[0] !== row.plan || next[1] !== row.state) {
          save.run(...next as [string, string], row.id);
        }
      } catch (e) { // une alerte illisible n'arrête pas les autres
        console.error("alerte de départ :", (e as Error).message);
      }
    }
  };
}
