import type { ActiveBikeAlert, BikeAlertKind } from "../shared/bikes.ts";
import type { Db } from "./db.ts";
import { hour } from "../shared/depart.ts";
import { notify } from "./notifications.ts";

// Alertes d'une station de vélos, par appareil et sans compte : « un vélo est revenu », « il n'en reste qu'un ». Une seule
// notification chacune.

const MIN = 60_000;
const BACK_MS = 3 * 60 * MIN; // « un vélo est revenu » : durée de l'alerte
const LAST_MAX_MS = 2 * 60 * MIN; // « il ne reste qu'un vélo » : fin choisie, au plus
const GONE_MS = 24 * 60 * MIN; // vide depuis plus longtemps : un retour est trop improbable pour le guetter
const STALE_MS = 10 * MIN; // comme /api/bikes
const KEPT_MS = 10 * MIN; // validité de la notification, et de l'alerte après son envoi ou sa fin : l'effacer efface l'autre
const MAX_ALERTS = 5; // par appareil

const iso = (t: number) => new Date(t).toISOString();
/** Dernier relevé de moins de 10 min. */
const reading = (db: Db, code: string, now: number) =>
  db.prepare(
    "SELECT available, fetched_at AS at FROM bike_status WHERE station_code = ? AND fetched_at > ? ORDER BY fetched_at DESC LIMIT 1",
  ).get(code, iso(now - STALE_MS)) as
    | { available: number; at: string }
    | undefined;

/** Alertes en cours d'un appareil. */
export const listBikeAlerts = (db: Db, device: number, now: number) =>
  db.prepare(
    `SELECT a.id, a.station_code AS code, s.nom, a.kind, a.until FROM bike_alerts a
     JOIN bike_stations s ON s.code = a.station_code
     WHERE a.device_id = ? AND a.sent_at IS NULL AND a.until > ? ORDER BY a.until`,
  ).all(device, iso(now)) as ActiveBikeAlert[];

export const removeBikeAlert = (db: Db, device: number, id: unknown) =>
  void (Number.isInteger(id) &&
    db.prepare("DELETE FROM bike_alerts WHERE id = ? AND device_id = ?")
      .run(id as number, device));

/** Pose une alerte, à la place de la même s'il y en a une. Rend le statut HTTP d'un refus. */
export function addBikeAlert(
  db: Db,
  device: number,
  body: unknown,
  now: number,
): 400 | 409 | 429 | undefined {
  const { code, kind, until } = (body ?? {}) as Record<string, unknown>;
  if (
    typeof code !== "string" || (kind !== "back" && kind !== "last") ||
    !db.prepare("SELECT 1 FROM bike_stations WHERE code = ?").get(code)
  ) return 400;
  let end = now + BACK_MS;
  if (kind === "last") {
    end = typeof until === "string" ? Date.parse(until) : NaN;
    if (!(end > now && end <= now + LAST_MAX_MS + MIN)) return 400; // 1 min : horloges décalées
  }
  // La station n'est plus dans l'état que montrait le site : l'alerte partirait aussitôt, ou n'a plus d'objet.
  const last = reading(db, code, now);
  if (!last || (kind === "back" ? last.available > 0 : last.available < 2)) {
    return 409;
  }
  if (
    kind === "back" &&
    !db.prepare(
      "SELECT 1 FROM bike_status WHERE station_code = ? AND fetched_at > ? AND available > 0 LIMIT 1",
    ).get(code, iso(now - GONE_MS))
  ) return 409;
  const active = listBikeAlerts(db, device, now);
  const same = active.find((a) => a.code === code && a.kind === kind);
  if (!same && active.length >= MAX_ALERTS) return 429;
  if (same) removeBikeAlert(db, device, same.id);
  db.prepare(
    "INSERT INTO bike_alerts (device_id, station_code, kind, until) VALUES (?, ?, ?, ?)",
  ).run(device, code, kind, iso(end));
}

const plural = (n: number) => `${n} vélo${n > 1 ? "s" : ""}`;

/** Examine les alertes en cours, à appeler toutes les 15 s. */
export function checkBikeAlerts(db: Db, now = Date.now()) {
  const old = iso(now - KEPT_MS);
  db.prepare("DELETE FROM bike_alerts WHERE sent_at < ? OR until < ?")
    .run(old, old);
  const rows = db.prepare(
    `SELECT a.id, a.device_id, a.station_code AS code, a.kind, s.nom FROM bike_alerts a
     JOIN bike_stations s ON s.code = a.station_code WHERE a.sent_at IS NULL AND a.until > ?`,
  ).all(iso(now)) as {
    id: number;
    device_id: number;
    code: string;
    kind: BikeAlertKind;
    nom: string;
  }[];
  for (const a of rows) {
    const last = reading(db, a.code, now);
    if (!last || (a.kind === "back" ? !last.available : last.available > 1)) {
      continue;
    }
    const n = last.available, at = hour(Date.parse(last.at));
    // En file avant d'être notée envoyée : après un arrêt entre les deux, la même clé ne repart pas.
    notify(db, { device: a.device_id }, {
      key: `velo|${a.id}`,
      title: a.kind === "back"
        ? `${plural(n)} à ${a.nom}`
        : n
        ? `Il ne reste qu'un vélo à ${a.nom}`
        : `Plus de vélo à ${a.nom}`,
      body: a.kind === "back"
        ? `La station n'est plus vide, relevé de ${at}. Un vélo peut repartir avant votre arrivée.`
        : n
        ? `Relevé de ${at}. Il peut partir avant votre arrivée.`
        : `La station s'est vidée, relevé de ${at}. Touchez pour voir les stations proches.`,
      url: `#/carte/velo/${encodeURIComponent(a.code)}`,
      tag: `velo-${a.code}`,
      expiresAt: now + KEPT_MS,
      urgency: "high",
    }, now);
    db.prepare("UPDATE bike_alerts SET sent_at = ? WHERE id = ?")
      .run(iso(now), a.id);
  }
}
