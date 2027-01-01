import type { BusLeg, nextStep, Trip, TripLeg } from "./trips.ts";

// Alerte de départ d'un trajet (server/departAlerts.ts) : ce que le site en dit au serveur, sans lieu ni adresse.

/** De quoi reconnaître un départ. */
export type Depart = {
  trip: string; // `Trip.id`
  start: string; // départ prévu, ISO
  lead: number; // ms du départ au premier bus, attente non comprise ; 0 sans bus
  follows: boolean; // à pied vers un bus : l'heure de partir suit son retard. Sinon (vélo, ou pas de bus), elle est fixe
};
export type DepartRequest = Depart & {
  dock?: string | null; // code de la station où prendre un vélo Optymo avant tout bus ; absent d'un ancien site
  seen: string | null; // passage du premier bus affiché quand on demande l'alerte, ISO
  // `gap` : ms entre la descente du bus précédent et cet arrêt, 0 pour le premier.
  buses: {
    id: string;
    midnight: number;
    on: number;
    off: number;
    gap: number;
  }[];
};
/** Un bus du trajet. Noms et heures de l'horaire officiel : ils restent valables si la course change de numéro. */
export type DepartBus = DepartRequest["buses"][number] & {
  ligne: string;
  course: string;
  from: string;
  to: string;
  code: string | null; // arrêt de montée
  dep: number;
  arr: number;
};
/** Une alerte active ; ses bus portent leur numéro de course actuel. `repeat` : posée par un trajet régulier. */
export type ActiveDepart = Depart & {
  id: number;
  buses: DepartBus[];
  repeat: boolean;
};

export function departOf(trip: Trip): DepartRequest {
  const buses: DepartRequest["buses"] = [];
  let way = 0, lead = 0, bike = false;
  let seen: string | null = null, dock: string | null = null;
  for (const leg of trip.legs) {
    if (leg.kind === "bus") {
      if (!buses.length) [lead, seen] = [way, leg.start];
      buses.push({ ...leg.run, gap: buses.length ? way : 0 });
      way = 0;
    } else {
      way += Date.parse(leg.end) - Date.parse(leg.start);
      bike ||= !buses.length && leg.kind !== "walk";
      if (!buses.length && leg.kind === "bike") dock ??= leg.from.code;
    }
  }
  return {
    trip: trip.id,
    start: trip.start,
    lead,
    follows: buses.length > 0 && !bike,
    dock,
    seen,
    buses,
  };
}

const SAME_MS = 2 * 60_000;
type Known = Depart & {
  buses: Pick<DepartBus, "id" | "midnight" | "on" | "off">[];
};
/**
 * Même départ, d'un calcul à l'autre : mêmes bus, entre les mêmes arrêts. Le reste bouge avec le direct et la position de
 * l'appareil. Sans bus, l'heure : tous les trajets à pied d'un jour ont le même `Trip.id`.
 */
export const sameDepart = (a: Known, b: Known) =>
  a.buses.length === b.buses.length &&
  (a.buses.length
    ? a.buses.every((x, i) =>
      (["id", "midnight", "on", "off"] as const).every((k) =>
        x[k] === b.buses[i][k]
      )
    )
    : a.trip === b.trip &&
      Math.abs(Date.parse(a.start) - Date.parse(b.start)) < SAME_MS);

// L'application (src/lib/tracking.ts) prévient elle-même du départ d'un trajet suivi, avec les mêmes règles que le serveur, en plus
// simple : elle n'a que les trajets recalculés.

const MIN = 60_000;
/** Avant le départ : ouvrir l'application pour le direct, se préparer, partir. */
const TIMED = { ouvrez: 30 * MIN, preparez: 10 * MIN, partez: 0 };
export type CallKind = keyof typeof TIMED | "retard" | "rate";
/** Alerte à montrer. `at` : à programmer pour cette heure (ms) ; null : tout de suite. Une même `kind` remplace la précédente. */
export type Call = {
  kind: CallKind;
  at: number | null;
  title: string;
  body: string;
};
/** Où en sont ces alertes. `start`, `dep` : départ et premier bus (ms) qu'elles annoncent. */
export type Leave = {
  start: number;
  dep: number | null;
  live: boolean; // ce bus était suivi en direct : les textes le disent
  done: CallKind[];
  left: number | null; // quand « Partez maintenant » a sonné, ou aurait dû
  told: number | null; // dernière heure de passage annoncée
  jump: number | null; // depuis quand de nouvelles heures, bien plus tardives, attendent d'être crues
  miss: number | null; // depuis quand un bus semble raté
};
// Comme JUMP_MS, CONFIRM_MS, LATE_MS et MISSED_MS de server/departAlerts.ts, qui disent pourquoi.
const JUMP_MS = 3 * MIN, CONFIRM_MS = 2 * MIN, LATE_MS = 5 * MIN;
const MISSED_MS = MIN;
const SAME_DUE_MS = 15_000; // en deçà, l'alerte déjà programmée convient
const TOO_LATE_MS = 2 * MIN; // application rouverte après l'heure : plus rien à dire

export const hour = (t: number) =>
  new Date(t).toLocaleTimeString("fr-FR", {
    timeZone: "Europe/Paris",
    hour: "2-digit",
    minute: "2-digit",
  });
const isBus = (l: TripLeg): l is BusLeg => l.kind === "bus";

/**
 * Alertes à montrer à l'instant `now` pour le trajet suivi, et leur nouvel état (`old` si rien ne change). `ahead` : le téléphone
 * fait sonner lui-même celles déjà programmées ; sinon elles sont rendues à leur heure.
 */
export function nextLeave(
  old: Leave | null,
  trip: Pick<Trip, "start" | "legs">,
  now: number,
  ahead: boolean,
): { leave: Leave; calls: Call[] } {
  const first = trip.legs.find(isBus), calls: Call[] = [];
  let start = Date.parse(trip.start);
  let dep = first ? Date.parse(first.start) : null;
  const leave: Leave = old ? { ...old, done: [...old.done] } : {
    start,
    dep,
    live: false,
    done: [],
    left: null,
    told: dep,
    jump: null,
    miss: null,
  };
  // Partir trop tôt vaut mieux que trop tard : un report d'un coup ne compte que s'il dure.
  const later = old &&
    Math.max(start - old.start, (dep ?? 0) - (old.dep ?? 0)) > JUMP_MS;
  leave.jump = later ? old.jump ?? now : null;
  if (later && now - leave.jump! < CONFIRM_MS) {
    [start, dep] = [old.start, old.dep];
  } else leave.jump = null;

  const lead = first
    ? Date.parse(first.start) - Date.parse(trip.start) - first.margin * 1000
    : 0;
  const source = first?.pupitre
    ? "Heure prévue en direct."
    : "Horaire officiel : nous ne voyons pas encore ce bus en direct.";
  const bus = first && dep !== null
    ? `Ligne ${first.ligne} vers ${first.course} à ${hour(dep)}, arrêt ${
      first.stops[0].nom
    }${
      lead >= MIN / 2 ? `, à ${Math.round(lead / MIN) || 1} min de chemin` : ""
    }. ${source}`
    : null;
  const textOf = (kind: keyof typeof TIMED) =>
    kind === "ouvrez"
      ? {
        title: `Votre trajet part à ${hour(start)}`,
        body: "Ouvrez l'application pour le suivre en direct.",
      }
      : kind === "preparez"
      ? {
        title: `Préparez-vous : départ à ${hour(start)}`,
        body: bus ?? "Votre trajet commence bientôt.",
      }
      : {
        title: "Partez maintenant",
        body: bus ?? "C'est l'heure de partir pour votre trajet.",
      };

  const live = !!first?.pupitre;
  const moved = !old || live !== old.live ||
    Math.abs(start - old.start) > SAME_DUE_MS ||
    Math.abs((dep ?? 0) - (old.dep ?? 0)) > SAME_DUE_MS;
  if (moved) [leave.start, leave.dep, leave.live] = [start, dep, live];
  for (const kind of ["ouvrez", "preparez", "partez"] as const) {
    if (leave.done.includes(kind)) continue;
    const due = leave.start - TIMED[kind];
    if (due > now) {
      if (moved) calls.push({ kind, at: due, ...textOf(kind) });
      continue;
    }
    leave.done.push(kind);
    const before = old ? old.start - TIMED[kind] : due; // l'heure programmée jusqu'ici
    const rang = ahead && before <= now;
    // Suivi après l'heure, ou application restée fermée : seul un départ tout proche vaut encore d'être dit.
    // Mais un départ qui vient d'être avancé se dit toujours.
    const passed = !old || now - Math.max(due, before) > TOO_LATE_MS;
    if (kind === "partez") leave.left = rang || passed ? before : now;
    const over = kind !== "partez" && leave.start <= now;
    if (kind !== "ouvrez" && !rang && !passed && !over) {
      calls.push({ kind, at: null, ...textOf(kind) });
    }
  }

  // Un bus à l'heure officielle ne fait que revenir à l'horaire quand il est perdu de vue : ce n'est pas un retard.
  if (
    first?.pupitre && dep !== null && leave.told !== null && dep > now &&
    dep - leave.told >= LATE_MS
  ) {
    calls.push({
      kind: "retard",
      at: null,
      title: `Ligne ${first.ligne} : ${hour(dep)} au lieu de ${
        hour(leave.told)
      }`,
      body: `Votre bus vers ${first.course} a du retard à l'arrêt ${
        first.stops[0].nom
      }.${
        leave.left === null && start > now ? ` Partez à ${hour(start)}.` : ""
      }`,
    });
    leave.told = dep;
  }

  const missed = trip.legs.find((l) =>
    l.kind === "bus" && Date.parse(l.start) > now &&
    (l === first
      ? leave.left !== null &&
        leave.left + lead > Date.parse(l.start) + MISSED_MS
      : l.margin * 1000 < -MISSED_MS)
  );
  leave.miss = missed ? leave.miss ?? now : null;
  if (
    missed?.kind === "bus" && !leave.done.includes("rate") &&
    now - leave.miss! >= CONFIRM_MS
  ) {
    leave.done.push("rate");
    calls.push({
      kind: "rate",
      at: null,
      title: missed === first
        ? "Vous risquez de rater votre bus"
        : "Vous risquez de rater votre correspondance",
      body: `Ligne ${missed.ligne} vers ${missed.course} à ${
        hour(Date.parse(missed.start))
      }, arrêt ${
        missed.stops[0].nom
      }. Ouvrez l'application pour voir les suivants.`,
    });
  }
  const same = old && JSON.stringify(old) === JSON.stringify(leave);
  return { leave: same ? old : leave, calls };
}

/** `nextStep` pour la bulle : aussi l'heure du bus qu'on va prendre à pied, et si elle vient du direct. `fresh` : heures récentes. */
export function liveText(
  step: NonNullable<ReturnType<typeof nextStep>>,
  legs: TripLeg[],
  fresh: boolean,
) {
  const { leg, at, text } = step, next = legs[legs.indexOf(leg) + 1];
  const live = (l: BusLeg) => fresh && l.pupitre !== null ? " en direct" : "";
  if (leg.kind === "walk" && next?.kind === "bus") {
    return `${text}, ligne ${next.ligne} à ${hour(Date.parse(next.start))}${
      live(next)
    }`;
  }
  return leg.kind === "bus" && at === leg.start
    ? text + live(leg).replace(" ", ", ")
    : text;
}
