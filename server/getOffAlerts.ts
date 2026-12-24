import type { Shape } from "./collector.ts";
import type { Db } from "./db.ts";
import { type Message, notify } from "./notifications.ts";
import type { GtfsTrip, Timetable } from "./timetable.ts";

// Alertes de descente : le serveur suit le bus et prévient un arrêt avant. Une ligne par alerte active (`getoff_alerts`),
// effacée dès qu'elle est envoyée, annulée, dépassée ou périmée.

/** Un bus situé sur son tracé, à son dernier relevé. */
export type Ride = {
  pupitre: string;
  course: string;
  run: string | null; // sa course du GTFS (`runKey`)
  shape: Shape;
  along: number;
  at: number; // heure du relevé (ms)
  eta: (rank: number) => number | null; // prévision brute, null à un arrêt déjà passé
  leaves: number; // départ (ms) du terminus s'il y attend encore, 0 sinon
};
/** Les bus en direct ; `busOf` : celui qui fait ou fera une course, encore sur la précédente au besoin. */
export type Live = {
  ride: (pupitre: string) => Ride | undefined;
  busOf: (run: string) => string | undefined;
};
export const runKey = (id: string, midnight: number) => `${id}|${midnight}`;

// Rejeu du 22 décembre 2026, alertes parties après l'arrêt / à moins de 20 s : 0,3 / 0,9 % avec 75 s, 0,5 / 2,1 % avec 60 s,
// 2,1 / 4,2 % sans cette avance.
const LEAD_MS = 75_000;
const BOARD_MS = 30_000; // trajet d'un arrêt : pas plus tôt avant la montée prévue
export const LOST_MS = 3 * 60_000; // sans situer le bus : au-delà, ses prévisions ne valent plus rien
const KEPT_MS = 20 * 60_000; // après l'heure prévue de descente : assez pour un retard, trop peu pour que le bus revienne
const SEARCH_MS = 3600_000; // avant le départ : plus tôt, aucun bus ne peut encore être celui d'un trajet
const MIN_TTL_MS = 15_000; // bus sur le point d'arriver : le temps de remettre la notification
const MAX_ALERTS = 10; // par appareil : deux trajets à 5 bus

const iso = (t: number) => new Date(t).toISOString();
const norm = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * Arrêts desservis par une course, avec leur rang sur notre tracé, -1 s'il nous est inconnu. Le tracé seul ne suffit pas : il
 * compte des arrêts voisins où la ligne ne s'arrête pas. 8 % des arrêts n'ont pas notre code (« Gare », « République » sur la
 * ligne 1) : c'est alors le nom qui les relie.
 */
export function servedStops(
  db: Db,
  tt: Timetable,
  trip: GtfsTrip,
  shape: Shape,
) {
  const names = new Map(
    (db.prepare("SELECT code, nom FROM stops").all() as {
      code: string;
      nom: string;
    }[]).map((s) => [s.code, norm(s.nom)]),
  );
  const out: { nom: string; rank: number }[] = [];
  let after = -1;
  for (let i = 0; i < trip.seq.length; i += 3) {
    const { nom, code } = tt.stops[trip.seq[i]];
    const find = (ok: (c: string) => boolean) =>
      shape.stops.findIndex((s, k) => k > after && ok(s.code));
    let rank = find((c) => c === code);
    if (rank < 0) rank = find((c) => names.get(c) === norm(nom));
    if (rank >= 0) after = rank;
    out.push({ nom, rank });
  }
  return out;
}
export type Served = ReturnType<typeof servedStops>;

type Row = {
  id: number;
  device_id: number;
  run: string;
  board_code: string | null;
  stop_code: string;
  prev_code: string | null;
  body: string;
  pupitre: string | null;
  course: string | null;
  due_at: string | null;
  stop_at: string;
  seen_at: string;
  expires_at: string;
};

/**
 * Heure (ms) où sonner, et heure prévue à l'arrêt de descente (rang `rank`). Au passage prévu à l'arrêt précédent (`prev`, -1
 * s'il nous est inconnu), et au moins `LEAD_MS` avant la descente : les positions ont 15 à 60 s de retard, et un arrêt sur dix
 * est à moins de 30 s du précédent. Arrêt précédent déjà passé : tout de suite, sauf si le bus y attend son départ.
 */
export function ringAt(ride: Ride, rank: number, prev: number) {
  const { stops } = ride.shape;
  const stop = ride.eta(rank)!;
  const passed = prev >= 0 && stops[prev].along <= ride.along;
  const before = prev < 0
    ? Infinity
    : passed
    ? ride.leaves || -Infinity
    : ride.eta(prev)!;
  return { due: Math.max(ride.at, Math.min(before, stop - LEAD_MS)), stop };
}

const insert = (db: Db, a: Omit<Row, "id">) => {
  // Une seule par bus d'un trajet, et une seule depuis le panneau d'un bus (`run` vide) : la nouvelle remplace l'ancienne.
  db.prepare("DELETE FROM getoff_alerts WHERE device_id = ? AND run = ?")
    .run(a.device_id, a.run);
  const { n } = db.prepare(
    "SELECT COUNT(*) AS n FROM getoff_alerts WHERE device_id = ?",
  ).get(a.device_id) as { n: number };
  if (n >= MAX_ALERTS) return false;
  db.prepare(`
    INSERT INTO getoff_alerts (device_id, run, board_code, stop_code, prev_code, body, pupitre, course, stop_at, seen_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      a.device_id,
      a.run,
      a.board_code,
      a.stop_code,
      a.prev_code,
      a.body,
      a.pupitre,
      a.course,
      a.stop_at,
      a.seen_at,
      a.expires_at,
    );
  return true;
};
const bodyOf = (nom: string, prev: string | undefined, ligne: string) =>
  `${nom}${prev ? `, juste après ${prev}` : ""}. Ligne ${ligne}.`;

export type Refusal = "stop" | "limit";

/** Depuis le panneau d'un bus, où l'usager se trouve : `stop` doit être devant le bus. `served` null : horaire inconnu. */
export function followBus(
  db: Db,
  deviceId: number,
  ride: Ride,
  stop: string,
  served: Served | null,
): Refusal | null {
  const { stops, ligne } = ride.shape;
  const rank = stops.findIndex((s) => s.code === stop);
  if (rank < 1 || stops[rank].along <= ride.along) return "stop";
  const k = served?.findIndex((s) => s.rank === rank) ?? -1;
  const nameOf = (code: string) =>
    (db.prepare("SELECT nom FROM stops WHERE code = ?").get(code) as
      | { nom: string }
      | undefined)?.nom ?? code;
  const prev = k > 0 ? served![k - 1] : {
    rank: rank - 1,
    nom: nameOf(stops[rank - 1].code),
  };
  const eta = ride.eta(rank)!;
  return insert(db, {
      device_id: deviceId,
      run: "",
      board_code: null,
      stop_code: stop,
      prev_code: stops[prev.rank]?.code ?? null,
      body: bodyOf(nameOf(stop), prev.nom, ligne),
      pupitre: ride.pupitre,
      course: ride.course,
      due_at: null,
      stop_at: iso(eta),
      seen_at: iso(ride.at),
      expires_at: iso(eta + KEPT_MS),
    })
    ? null
    : "limit";
}

/**
 * Depuis un trajet : la course `trip` du jour `midnight`, de l'arrêt de rang `on` à celui de rang `off` dans l'horaire. Le bus
 * est cherché tant que l'usager n'est pas monté (il peut changer au terminus), puis c'est celui-là qui est suivi.
 */
export function followRun(
  db: Db,
  deviceId: number,
  { trip, midnight, on, off }: {
    trip: GtfsTrip;
    midnight: number;
    on: number;
    off: number;
  },
  shape: Shape,
  served: Served,
  now = Date.now(),
): Refusal | null {
  const to = served[off], end = midnight + trip.seq[off * 3 + 1] * 1000;
  const from = served.slice(on, off).find((s) => s.rank >= 0);
  if (
    !to || on < 0 || on >= off || to.rank < 0 || !from || end + KEPT_MS < now
  ) return "stop";
  return insert(db, {
      device_id: deviceId,
      run: runKey(trip.id, midnight),
      board_code: shape.stops[from.rank].code,
      stop_code: shape.stops[to.rank].code,
      prev_code: shape.stops[served[off - 1].rank]?.code ?? null,
      body: bodyOf(to.nom, served[off - 1].nom, trip.ligne),
      pupitre: null,
      course: null,
      due_at: null,
      stop_at: iso(end),
      // Pas encore vu : on ne s'en inquiète que `LOST_MS` après l'heure du départ (dès cette heure, une fausse alerte de plus sur 50).
      seen_at: iso(
        Math.max(midnight + trip.seq[on * 3 + 2] * 1000, now),
      ),
      expires_at: iso(end + KEPT_MS),
    })
    ? null
    : "limit";
}

export const cancelAlert = (db: Db, deviceId: number, id: number) =>
  db.prepare("DELETE FROM getoff_alerts WHERE id = ? AND device_id = ?")
    .run(id, deviceId);

/** Alertes actives d'un appareil. `seen` : bus situé il y a peu. */
export const listAlerts = (db: Db, deviceId: number, now = Date.now()) =>
  (db.prepare(`
    SELECT a.*, s.nom FROM getoff_alerts a LEFT JOIN stops s ON s.code = a.stop_code
    WHERE device_id = ? ORDER BY id`).all(deviceId) as (Row & {
    nom: string | null;
  })[]).map((a) => ({
    id: a.id,
    run: a.run,
    pupitre: a.pupitre,
    stop: { code: a.stop_code, nom: a.nom ?? a.stop_code },
    state: a.due_at === null
      ? "waiting" as const
      : now - Date.parse(a.seen_at) > LOST_MS
      ? "lost" as const
      : "following" as const,
  }));

/**
 * Avance les alertes et envoie celles qui sont dues, à appeler toutes les quelques secondes. L'heure d'envoi est gardée en
 * base : elle reste bonne entre deux relevés, si le bus n'est plus situé pendant `LOST_MS`, et après un redémarrage.
 * `since` : démarrage du serveur ; un bus n'est pas perdu parce que nous étions arrêtés.
 */
export function checkAlerts(
  db: Db,
  live: () => Live,
  since: number,
  now = Date.now(),
) {
  db.prepare(
    "DELETE FROM getoff_alerts WHERE expires_at < ? OR device_id NOT IN (SELECT id FROM push_devices)",
  ).run(iso(now));
  // Bus pas encore trouvé : `seen_at` est l'heure de son départ.
  const alerts = db.prepare("SELECT * FROM getoff_alerts WHERE seen_at < ?")
    .all(iso(now + SEARCH_MS)) as Row[];
  if (!alerts.length) return;
  const { ride: rideOf, busOf } = live();
  const update = db.prepare(`
    UPDATE getoff_alerts SET pupitre = ?, course = ?, due_at = ?, stop_at = ?, seen_at = ?, expires_at = ? WHERE id = ?`);
  for (const a of alerts) {
    const send = (kind: string, title: string, body: string) => {
      const m: Message = {
        key: `descente|${a.id}|${kind}`,
        title,
        body,
        url: a.pupitre ? `#/carte/bus/${a.pupitre}` : "#/carte",
        tag: "descente",
        expiresAt: Math.max(Date.parse(a.stop_at), now + MIN_TTL_MS),
        urgency: "high",
      };
      notify(db, { device: a.device_id }, m, now);
    };
    const pupitre = a.pupitre ?? busOf(a.run);
    const ride = pupitre ? rideOf(pupitre) : undefined;
    if (a.pupitre && ride && ride.course !== a.course) {
      send(
        "destination",
        "Votre bus change de destination",
        `Il affiche maintenant « ${ride.course} ». Surveillez votre arrêt : ${a.body}`,
      );
      cancelAlert(db, a.device_id, a.id);
      continue;
    }
    const rankOf = (code: string | null) =>
      ride?.shape.stops.findIndex((s) => s.code === code) ?? -1;
    const rank = rankOf(a.stop_code);
    if (pupitre && !a.pupitre && ride?.run !== a.run) {
      // Bus trouvé, encore sur sa course précédente.
      if (now - Date.parse(a.seen_at) > LOST_MS / 2) {
        db.prepare("UPDATE getoff_alerts SET seen_at = ? WHERE id = ?")
          .run(a.seen_at = iso(now), a.id);
      }
    } else if (ride && rank >= 0) {
      const { stops } = ride.shape;
      if (stops[rank].along < ride.along) {
        cancelAlert(db, a.device_id, a.id); // passé : jamais d'alerte après l'arrêt
        continue;
      }
      const board = rankOf(a.board_code);
      const aboard = a.pupitre !== null || board < 0 ||
        stops[board].along <= ride.along;
      if (a.seen_at !== iso(ride.at) || !a.due_at || aboard !== !!a.pupitre) {
        const { due, stop } = ringAt(ride, rank, rankOf(a.prev_code));
        a.pupitre = aboard ? ride.pupitre : null;
        a.course = aboard ? ride.course : null;
        a.due_at = iso(
          aboard ? due : Math.max(due, ride.eta(board)! - BOARD_MS),
        );
        a.stop_at = iso(stop);
        a.seen_at = iso(ride.at);
        a.expires_at = iso(stop + KEPT_MS);
        update.run(
          a.pupitre,
          a.course,
          a.due_at,
          a.stop_at,
          a.seen_at,
          a.expires_at,
          a.id,
        );
      }
    }
    const seen = Date.parse(a.seen_at);
    if (a.due_at && a.due_at <= iso(now) && now - seen <= LOST_MS) {
      // Avant l'arrêt précédent, « au prochain arrêt » ferait descendre trop tôt.
      const prev = rankOf(a.prev_code);
      const next = ride && prev >= 0 && (ride.eta(prev) ?? 0) <= now;
      send(
        "descendre",
        next ? "Descendez au prochain arrêt" : "Préparez-vous à descendre",
        a.body,
      );
      cancelAlert(db, a.device_id, a.id);
    } else if (
      now - Math.max(seen, since) > LOST_MS &&
      (!a.due_at || a.stop_at > iso(now)) // l'arrêt est sans doute passé pendant une panne du serveur
    ) {
      send(
        "perdu",
        a.due_at
          ? "Nous ne voyons plus votre bus"
          : "Nous ne voyons pas votre bus",
        `Surveillez votre arrêt : ${a.body}`,
      );
    }
  }
}
