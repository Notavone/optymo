import { useState } from "react";
import type { ActiveBikeAlert, BikeAlertKind } from "../../shared/bikes.ts";
import { type BikeStation, HttpError, time, useNow } from "../lib/api.ts";
import { href } from "../lib/route.ts";
import { useDeviceAlerts } from "./DepartAlert.tsx";
import { Icon, secondary, textLink } from "./ui.tsx";

const failure = (e: unknown) => {
  const status = e instanceof HttpError ? e.status : 0;
  return status === 409 ? "Le nombre de vélos vient de changer. Regardez-le de nouveau, puis réessayez."
    : status === 429 ? "Vous avez déjà 5 alertes de station. Annulez-en une dans la page Compte pour ajouter celle-ci."
    : "Cela n'a pas marché. Vérifiez votre connexion, puis réessayez.";
};
/** Les alertes de station de cet appareil. */
export const useBikeAlerts = (key?: string) => useDeviceAlerts<ActiveBikeAlert>("/api/bike-alerts", failure, key);
export const BIKE_ALERT: Record<BikeAlertKind, string> = { back: "Un vélo de retour", last: "Plus qu'un vélo" };

const GONE_MS = 24 * 3600_000; // comme le serveur : vide depuis plus longtemps, l'alerte n'est pas proposée
const DURATIONS = [[30, "30 min"], [60, "1 h"], [120, "2 h"]] as const;

/** Notification quand un vélo revient dans une station vide, ou quand il n'en reste qu'un. */
export default function BikeAlert({ s, emptySince }: { s: BikeStation; emptySince: string | null }) {
  const { state, alerts, busy, error, add, cancel } = useBikeAlerts(s.code);
  const [minutes, setMinutes] = useState(60);
  const now = useNow();
  const mine = alerts.filter((a) => a.code === s.code && Date.parse(a.until) > now);
  if (state === undefined || state === "unsupported") return null;
  const wanted: BikeAlertKind | null = s.available === null ? null
    : s.available === 0 ? (emptySince !== null && now - Date.parse(emptySince) < GONE_MS ? "back" : null)
    : s.available > 1 ? "last" : null;
  const offer = wanted !== null && !mine.some((a) => a.kind === wanted);
  if (!mine.length && !offer && !error) return null;
  return (
    <div className="space-y-2">
      {mine.map((a) => (
        <div key={a.id}>
          <button type="button" className={`${secondary} w-full`} disabled={busy} onClick={() => cancel(a.id)}><Icon name="close" />Annuler l'alerte</button>
          <p role="status" className="mt-1 text-sm text-ardoise">
            {a.kind === "back" ? "Vous serez prévenu dès qu'un vélo revient" : "Vous serez prévenu s'il ne reste qu'un vélo, ou plus aucun"}, jusqu'à {time(a.until)}.
          </p>
        </div>
      ))}
      {offer && (state === "install" || state === "denied" ? (
        <p>
          {state === "install" ? "Pour recevoir une alerte de cette station, installez d'abord l'application" : "Pour recevoir une alerte de cette station, autorisez d'abord les notifications"} :{" "}
          <a className={textLink} href={href("compte")}>voir comment</a>.
        </p>
      ) : wanted === "back" ? (
        <>
          <button type="button" className={`${secondary} w-full`} disabled={busy} onClick={() => add({ code: s.code, kind: "back" })}>
            <Icon name="cloche" />Me prévenir quand un vélo revient
          </button>
          <p className="text-sm text-ardoise">Pendant 3 h, une seule notification.</p>
        </>
      ) : (
        <div className="flex gap-2">
          <button type="button" className={`${secondary} flex-1`} disabled={busy}
            onClick={() => add({ code: s.code, kind: "last", until: new Date(Date.now() + minutes * 60_000).toISOString() })}>
            <Icon name="cloche" />Me prévenir s'il n'en reste qu'un
          </button>
          <select aria-label="Pendant combien de temps" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}
            className="min-h-11 rounded-md border border-trait bg-surface px-2">
            {DURATIONS.map(([m, label]) => <option key={m} value={m}>{label}</option>)}
          </select>
        </div>
      ))}
      {error && <p role="alert" className="text-sm text-vide">{error}</p>}
    </div>
  );
}
