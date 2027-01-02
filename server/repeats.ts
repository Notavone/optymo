import { departOf, sameDepart } from "../shared/depart.ts";
import {
  areOptions,
  isPoint,
  modesFor,
  PLACE_KINDS,
  type PlaceKind,
  type Repeat,
  type RepeatEnd,
  type SavedRepeat,
  type Trip,
  TRIP_MODES,
  type TripAnswer,
  type TripQuery,
} from "../shared/trips.ts";
import { hour } from "../shared/depart.ts";
import { type Db, transaction } from "./db.ts";
import {
  addDepart,
  type Plan,
  planOf,
  type State as AlertState,
} from "./departAlerts.ts";
import { UNSURE_MS } from "./journeys.ts";
import { notify } from "./notifications.ts";
import { listPlaces } from "./places.ts";
import { isHoliday } from "./predictor.ts";
import type { Timetable } from "./timetable.ts";

// Trajets réguliers d'un compte. Chaque jour choisi, le serveur cherche le trajet puis demande, pour chaque appareil du compte,
// la même alerte que « Me prévenir du départ » (departAlerts.ts), et cherche un autre trajet si celui-ci ne tient plus avant le
// départ. Données privées, comme Maison et Travail : ni journal, ni adresse, ni texte de notification.

const MIN = 60_000;
const EARLY_MS = 5 * 60 * MIN; // « arriver à » : premier calcul, qui dit quand partir. Le plus long trajet dure environ 2 h
const FIRST_MS = 90 * MIN; // « partir à » : premier calcul. Et pas avant : dire qu'il n'y a pas de trajet
const FINAL_MS = 30 * MIN; // avant de partir : calcul définitif, avec les bus suivis en direct
const FAR_MS = 2 * 60 * MIN; // un trajet si loin de l'heure voulue (premier bus du lendemain) n'en est pas un
const AGAIN_MS = 30 * MIN; // sans trajet : nouvelle recherche
const RETRY_MS = 2 * MIN; // trajet compromis, sans autre à proposer
const TIGHT_MS = 10 * MIN; // ce que vaut d'éviter une correspondance serrée : une sur dix est ratée
const MAX_REPEATS = 10; // par compte

type State = {
  at: number; // heure voulue du prochain départ, ou de l'arrivée
  since: number; // depuis quand on l'attend
  done: number; // `at` du dernier confié aux alertes : ne jamais le refaire
  start: number | null; // départ trouvé au premier calcul
  depart: Plan | null; // trajet confié aux alertes
  devices: number[]; // appareils qui l'ont reçu
  retry: number;
};
type Row = {
  id: number;
  user_id: number;
  plan: string;
  next_at: string | null;
  state: string;
};
const iso = (t: number) => new Date(t).toISOString();

/** Première heure voulue après `after` : un des jours choisis (jour de Paris), hors jours fériés. */
export function nextTime({ days, time }: Repeat, after: number) {
  const today = Temporal.Instant.fromEpochMilliseconds(after)
    .toZonedDateTimeISO("Europe/Paris").toPlainDate();
  for (let i = 0;; i++) {
    const day = today.add({ days: i });
    if (!days.includes(day.dayOfWeek) || isHoliday(day)) continue;
    // Au changement d'heure : 2 h 30 devient 3 h 30 en mars, et c'est le premier des deux en octobre.
    const at =
      day.toZonedDateTime({ timeZone: "Europe/Paris", plainTime: time })
        .epochMilliseconds;
    if (at > after) return at;
  }
}

/** Attend le prochain départ après `after`. */
const waiting = (
  plan: Repeat,
  now: number,
  after: number,
  done = 0,
): State => ({
  at: nextTime(plan, after),
  since: now,
  done,
  start: null,
  depart: null,
  devices: [],
  retry: 0,
});
const firstLook = (plan: Repeat, s: State) =>
  iso(s.at - (plan.arriveBy ? EARLY_MS : FIRST_MS));

const isKind = (x: unknown): x is PlaceKind =>
  (PLACE_KINDS as readonly unknown[]).includes(x);
function endOf(x: unknown): RepeatEnd | null {
  if (isKind(x)) return x;
  const { nom } = (x ?? {}) as { nom?: unknown };
  if (
    !isPoint(x) || typeof nom !== "string" || !nom.trim() || nom.length > 200
  ) return null;
  return { nom: nom.trim(), lat: x.lat, lng: x.lng };
}
/** Trajet régulier reçu du site, null s'il est invalide. */
function repeatOf(body: unknown): Repeat | null {
  const { days, time, ...b } = (body ?? {}) as Partial<Repeat>;
  const from = endOf(b.from), to = endOf(b.to);
  if (
    !from || !to || JSON.stringify(from) === JSON.stringify(to) ||
    !areOptions(b) || !modesFor(b.modes, b.wheelchair).length ||
    typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
    !Array.isArray(days) || !days.length ||
    !days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)
  ) return null;
  const { arriveBy, modes, maxTransfers, wheelchair } = b;
  return {
    from,
    to,
    days: [1, 2, 3, 4, 5, 6, 7].filter((d) => days.includes(d)),
    time,
    arriveBy,
    modes: TRIP_MODES.filter((m) => modes.includes(m)),
    maxTransfers,
    wheelchair,
  };
}

const rowsOf = (db: Db, userId: number) =>
  db.prepare("SELECT * FROM repeats WHERE user_id = ? ORDER BY id")
    .all(userId) as Row[];

export const listRepeats = (db: Db, userId: number): SavedRepeat[] =>
  rowsOf(db, userId).map(({ id, plan, next_at }) => ({
    ...JSON.parse(plan) as Repeat,
    id,
    paused: next_at === null,
  }));

/** Retire ses alertes et ses messages pas encore partis ; avec `all`, oublie aussi ceux déjà envoyés, qui pourront resservir. */
function silence(db: Db, { id, user_id }: Row, all: boolean) {
  db.prepare("DELETE FROM depart_alerts WHERE repeat_id = ?").run(id);
  db.prepare(
    `DELETE FROM notifications WHERE user_id = ? AND key LIKE ? ${
      all ? "" : "AND next_try_at IS NOT NULL"
    }`,
  ).run(user_id, `regulier|${id}|%`);
}

function restart(db: Db, row: Row, plan: Repeat, paused: boolean, now: number) {
  const text = JSON.stringify(plan), { done } = JSON.parse(row.state) as State;
  silence(db, row, text !== row.plan || !paused && row.next_at !== null);
  // Déjà parti aujourd'hui : attendre la fois suivante.
  const s = waiting(plan, now, Math.max(now, done), done);
  db.prepare("UPDATE repeats SET plan = ?, next_at = ?, state = ? WHERE id = ?")
    .run(text, paused ? null : firstLook(plan, s), JSON.stringify(s), row.id);
}

/** Enregistre `{ id?, paused, ...Repeat }` (non vérifié) ; rend le code de l'erreur s'il est refusé. */
export function saveRepeat(
  db: Db,
  userId: number,
  body: unknown,
  now = Date.now(),
): 400 | 404 | 429 | undefined {
  const { id, paused = false } = (body ?? {}) as Partial<SavedRepeat>;
  const plan = repeatOf(body), rows = rowsOf(db, userId);
  if (!plan || typeof paused !== "boolean") return 400;
  if (id !== undefined) {
    const row = rows.find((r) => r.id === id);
    if (!row) return 404;
    return void restart(db, row, plan, paused, now);
  }
  if (rows.length >= MAX_REPEATS) return 429;
  const s = waiting(plan, now, now);
  db.prepare(
    "INSERT INTO repeats (user_id, plan, next_at, state) VALUES (?, ?, ?, ?)",
  ).run(
    userId,
    JSON.stringify(plan),
    paused ? null : firstLook(plan, s),
    JSON.stringify(s),
  );
}

export function removeRepeat(db: Db, userId: number, id: unknown) {
  const row = rowsOf(db, userId).find((r) => r.id === id);
  if (!row) return;
  silence(db, row, true);
  db.prepare("DELETE FROM repeats WHERE id = ?").run(row.id);
}

/** Maison ou Travail a changé ou n'existe plus : les trajets qui y mènent sont à recalculer. */
export function placeChanged(
  db: Db,
  userId: number,
  kind: string,
  now = Date.now(),
) {
  for (const row of rowsOf(db, userId)) {
    const plan = JSON.parse(row.plan) as Repeat;
    if (plan.from !== kind && plan.to !== kind) continue;
    restart(db, row, plan, row.next_at === null, now);
  }
}

/**
 * Le premier trajet que proposerait le site à cette heure, sauf si un autre évite une correspondance serrée à peu de frais : ni
 * beaucoup plus tard, ni avec plus de 5 min de marche en plus. `late` : on n'arrivera déjà plus à l'heure, donc au plus tôt.
 */
function choose(
  { trips }: TripAnswer,
  { at, arriveBy }: TripQuery,
  now: number,
  late: boolean,
) {
  const unsure = (t: Trip) => t.legs.some((l) => l.unsure);
  const arrival = (t: Trip) => Date.parse(t.end) + (unsure(t) ? UNSURE_MS : 0);
  if (late) trips = trips.toSorted((a, b) => arrival(a) - arrival(b));
  const wanted = Date.parse(at);
  const [best, ...others] = trips.filter((t) =>
    arriveBy
      ? Date.parse(t.end) >= wanted - FAR_MS
      : Date.parse(t.start) <= Math.max(wanted, now) + FAR_MS
  );
  const cost = (t: Trip) => arriveBy ? -Date.parse(t.start) : Date.parse(t.end);
  const tight = (t: Trip) => t.legs.some((l) => l.kind === "bus" && l.tight);
  return best && tight(best) &&
      others.find((t) =>
        !tight(t) && (unsure(best) || !unsure(t)) &&
        t.walk <= best.walk + 5 * 60 &&
        cost(t) - cost(best) <= TIGHT_MS
      ) || best;
}

type Search = (q: TripQuery, now: number) => Promise<TripAnswer | null>;
/**
 * Rend la fonction qui examine les trajets réguliers dus, à appeler toutes les 15 s. Une recherche à la fois : celles des usagers
 * passent avant la suivante. Tout l'état est en base : après un arrêt du serveur, on reprend là où on en était, et un départ
 * passé entre-temps est sauté.
 */
export function createRepeatWatch(
  db: Db,
  timetable: () => Timetable | null,
  search: Search,
  clock = Date.now,
) {
  const one = db.prepare("SELECT * FROM repeats WHERE id = ?");
  const save = db.prepare(
    "UPDATE repeats SET next_at = ?, state = ? WHERE id = ?",
  );
  const alertsOf = db.prepare(
    "SELECT id, device_id, state FROM depart_alerts WHERE repeat_id = ?",
  );
  const devicesOf = db.prepare("SELECT id FROM push_devices WHERE user_id = ?");
  /** Alertes et état ensemble : un arrêt entre les deux donnerait une seconde alerte. */
  const together = (job: () => void) => transaction(db, job);

  async function look(row: Row) {
    const plan: Repeat = JSON.parse(row.plan), s: State = JSON.parse(row.state);
    const next = (t: number) =>
      void save.run(iso(t), JSON.stringify(s), row.id);
    const finish = () => {
      const now = clock();
      const done = s.depart ? s.at : s.done;
      const n = waiting(plan, now, Math.max(now, s.at), done);
      save.run(firstLook(plan, n), JSON.stringify(n), row.id);
    };
    const tell = (kind: string, title: string, body: string) =>
      notify(db, { user: row.user_id }, {
        key: `regulier|${row.id}|${kind}`,
        title,
        body,
        url: "#/compte/trajets",
        tag: `regulier-${row.id}`,
        expiresAt: s.at + 10 * MIN,
        urgency: "high",
      }, clock());
    const asked = `${plan.arriveBy ? "arriver" : "partir"} à ${hour(s.at)}`;

    const now = clock();
    // À relire après chaque recherche : l'usager a pu se déconnecter, annuler ou partir entre-temps.
    const devices = () =>
      (devicesOf.all(row.user_id) as { id: number }[]).map((d) => d.id);
    const alerts = () =>
      (alertsOf.all(row.id) as {
        id: number;
        device_id: number;
        state: string;
      }[]).map((a) => ({ ...a, state: JSON.parse(a.state) as AlertState }));
    const places = listPlaces(db, row.user_id);
    const [from, to] = [plan.from, plan.to]
      .map((x) => typeof x === "string" ? places[x] : x);
    /** Le trajet à prendre. undefined : aucun ; null : à redemander, ou la demande a changé pendant la recherche. */
    const find = async (at: number, arriveBy: boolean) => {
      const { modes, maxTransfers, wheelchair } = plan;
      const q: TripQuery = {
        from: { lat: from!.lat, lng: from!.lng },
        to: { lat: to!.lat, lng: to!.lng },
        at: iso(at),
        arriveBy,
        modes,
        maxTransfers,
        wheelchair,
      };
      const answer = await search(q, now);
      const same = one.get(row.id) as Row | undefined;
      if (
        same?.plan !== row.plan || same.state !== row.state ||
        same.next_at !== row.next_at
      ) return null;
      if (answer) return choose(answer, q, now, plan.arriveBy && !arriveBy);
      next(clock() + MIN);
      return null;
    };
    /** Vérifié sur l'horaire, comme une demande du site ; null si le worker n'a pas encore le même. */
    const planned = (trip: Trip): Plan | null => {
      const tt = timetable();
      const p = tt && planOf(tt, departOf(trip), clock(), db);
      return p && {
        ...p,
        ...(trip.legs.some((l) => l.unsure) &&
          { note: "Accès en fauteuil non garanti." }),
      };
    };
    const give = (device: number, depart: Plan) =>
      addDepart(db, device, depart, clock(), timetable(), null, row.id);

    /** Bus raté, ou station de vélos vide : chercher un autre trajet. */
    const failed = (a: { state: AlertState }) => a.state.warned || a.state.dry;

    if (s.depart) {
      const start = Date.parse(s.depart.start);
      const given = alerts();
      // Parti sur un appareil, donc sur tous ; ou plus rien à attendre.
      if (
        given.some((a) => a.state.left !== null) ||
        (given.length
          ? given.every((a) => a.state.over !== null && !failed(a))
          : now >= start)
      ) return finish();
      // Un appareil connecté depuis reçoit l'alerte ; celui où elle a été annulée, non.
      const added = now < start
        ? devices().filter((d) => !s.devices.includes(d))
        : [];
      if (added.length) {
        together(() => {
          for (const d of added) give(d, s.depart!);
          s.devices.push(...added);
          next(now);
        });
        row = one.get(row.id) as Row;
      }
      if (!given.some(failed) || now < s.retry || !from || !to) {
        return;
      }
      let trip = await find(s.at, plan.arriveBy);
      // Plus moyen d'arriver à l'heure : le plus tôt possible.
      if (trip === undefined && plan.arriveBy) trip = await find(now, false);
      if (trip === null) return;
      const depart = trip && planned(trip);
      // `sameDepart` ne regarde que les bus : la station compte ici. Quand elle seule manque, un trajet qui en repart n'aide pas.
      const { dock } = s.depart;
      const back = !!dock && depart?.dock?.code === dock.code;
      if (
        !depart || (back && !given.some((a) => a.state.warned)) ||
        (sameDepart(depart, s.depart) && (back || !dock))
      ) {
        s.retry = now + RETRY_MS;
        return next(now);
      }
      const waits = alerts();
      if (!waits.length || waits.some((a) => a.state.left !== null)) return;
      const [old] = s.depart.buses, [bus] = depart.buses;
      const lost = old
        ? `Votre trajet prévu avec la ligne ${old.ligne} de ${hour(old.dep)}`
        : "Votre trajet prévu";
      const dry = s.depart.dock && !waits.some((a) => a.state.warned)
        ? `Plus de vélo à ${s.depart.dock.nom}.`
        : null;
      const take = [
        depart.dock && `un vélo à ${depart.dock.nom}`,
        bus &&
        `la ligne ${bus.ligne} vers ${bus.course} à ${
          hour(bus.dep)
        }, arrêt ${bus.from}`,
      ].filter(Boolean).join(", puis ");
      together(() => {
        for (const a of waits) {
          db.prepare("DELETE FROM depart_alerts WHERE id = ?").run(a.id);
          const id = give(a.device_id, depart);
          if (id === null) continue;
          notify(db, { device: a.device_id }, {
            key: `depart|${id}|change`, // effacée avec l'alerte
            title: `Nouveau départ à ${hour(Date.parse(depart.start))}`,
            body: [
              dry ?? `${lost} n'est plus possible.`,
              take ? `Prenez ${take}.` : "Le nouveau se fait sans bus.",
              `Arrivée vers ${hour(Date.parse(trip!.end))}.`,
              ...(depart.note ? [depart.note] : []),
            ].join(" "),
            url: depart.dock
              ? `#/carte/velo/${encodeURIComponent(depart.dock.code)}`
              : bus?.code
              ? `#/carte/arret/${encodeURIComponent(bus.code)}`
              : "#/carte",
            tag: `depart-${a.id}-rate`, // à la place de « vous risquez de rater votre bus »
            expiresAt: Date.parse(depart.start) + 10 * MIN,
            urgency: "high",
          }, clock());
        }
        s.depart = depart;
        s.retry = 0;
        next(now);
      });
      return;
    }

    if (now >= (s.start ?? s.at)) return finish(); // serveur arrêté trop longtemps : l'heure est passée
    if (!devices().length) return next(now + 5 * MIN); // personne à prévenir pour l'instant
    const tellFrom = s.at - FIRST_MS;
    if (!from || !to) {
      if (now < tellFrom) return next(tellFrom);
      tell(
        "lieu",
        "Trajet régulier à modifier",
        "Un de ses lieux a été supprimé de votre compte. Touchez pour en choisir un autre.",
      );
      return finish();
    }
    let trip = await find(s.at, plan.arriveBy);
    // Un trajet convenait, son bus a pris du retard : le plus tôt possible vaut mieux qu'aucune alerte.
    const late = trip === undefined && plan.arriveBy && s.start !== null;
    if (late) trip = await find(now, false);
    if (trip === null) return;
    if (!trip) {
      s.start = null;
      if (now < tellFrom) return next(tellFrom);
      // Demandé trop tard pour arriver à l'heure aujourd'hui : rien d'anormal.
      if (!plan.arriveBy || s.since < tellFrom) {
        tell(
          `${s.at}|aucun`,
          `Pas de trajet pour ${asked}`,
          "Nous n'en avons trouvé aucun pour votre trajet régulier. Nous vous préviendrons si cela change.",
        );
      }
      return next(now + AGAIN_MS);
    }
    const start = Date.parse(trip.start);
    if (start - now > FINAL_MS) {
      s.start = start;
      return next(start - FINAL_MS);
    }
    const depart = planned(trip);
    if (!depart) return next(now + MIN);
    if (late) {
      depart.note = [
        `Vous risquez d'arriver après ${hour(s.at)}.`,
        ...(depart.note ? [depart.note] : []),
      ].join(" ");
    }
    s.devices = devices();
    if (!s.devices.length) return next(now + 5 * MIN);
    s.depart = depart;
    together(() => {
      for (const d of s.devices) give(d, depart);
      next(now); // à suivre dès le prochain passage
    });
  }

  const due = db.prepare(
    "SELECT id FROM repeats WHERE next_at <= ? ORDER BY next_at",
  );
  let busy = false;
  return async () => {
    if (busy || !timetable()) return;
    busy = true;
    try {
      for (const { id } of due.all(iso(clock())) as { id: number }[]) {
        const row = one.get(id) as Row | undefined;
        if (!row?.next_at || row.next_at > iso(clock())) continue; // changé depuis
        try {
          await look(row);
        } catch {
          // Sans le détail : une erreur peut citer les lieux.
          console.error("trajet régulier : examen impossible");
          db.prepare(
            "UPDATE repeats SET next_at = ? WHERE id = ? AND next_at IS NOT NULL",
          ).run(iso(clock() + MIN), id);
        }
      }
    } catch {
      // Base pleine ou verrouillée : au prochain passage. Une promesse rejetée ici arrêterait tout le serveur.
      console.error("trajets réguliers : base indisponible");
    } finally {
      busy = false;
    }
  };
}
