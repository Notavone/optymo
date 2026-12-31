import { useEffect, useRef, useState } from "react";
import { type ActiveDepart, departOf, sameDepart } from "../../shared/depart.ts";
import type { Trip } from "../../shared/trips.ts";
import { HttpError, postJson, time, useNow } from "../lib/api.ts";
import { deviceEndpoint, ensureDevice, useNotifications } from "../lib/notifications.ts";
import { href } from "../lib/route.ts";
import { dayOf } from "../lib/trips.ts";
import { Icon, secondary, textLink } from "./ui.tsx";

const failure = (e: unknown) => {
  const status = e instanceof HttpError ? e.status : 0;
  return status === 400 || status === 409 ? "Ce trajet n'est plus valable. Actualisez-le, puis réessayez."
    : status === 429 ? "Vous avez déjà 10 alertes de départ. Annulez-en une dans la page Compte pour ajouter celle-ci."
    : status === 503 ? "Les horaires se chargent. Réessayez dans une minute."
    : "Cela n'a pas marché. Vérifiez votre connexion, puis réessayez.";
};

/** Les alertes de cet appareil sur la route `api`, relues quand `key` change, toutes les 30 s et au retour sur l'appli (une alerte envoyée n'y est plus), et de quoi les changer. */
export function useDeviceAlerts<T>(api: string, failure: (e: unknown) => string, key?: string) {
  const state = useNotifications();
  const [alerts, setAlerts] = useState<T[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0); // une lecture partie avant un clic ne doit pas en effacer le résultat
  const tick = useNow(30_000);
  useEffect(() => setError(null), [key, state]);
  // Le serveur sait ce qui est actif, même après un rechargement. Relu aussi quand les notifications changent.
  useEffect(() => {
    const n = ++latest.current;
    deviceEndpoint()
      .then((endpoint) => endpoint ? postJson<T[]>(`${api}/list`, { endpoint }) : [])
      .then((list) => { if (n === latest.current) setAlerts(list); })
      .catch(() => {}); // sans réseau, ou appareil inconnu du serveur
  }, [key, state, tick]);

  const run = (job: () => Promise<T[]>) => {
    setBusy(true);
    setError(null);
    job().then((list) => { latest.current++; setAlerts(list); }).catch((e) => setError(failure(e))).finally(() => setBusy(false));
  };
  const cancel = (id: number) =>
    run(async () => {
      const endpoint = await deviceEndpoint();
      return endpoint ? postJson<T[]>(api, { endpoint, id }, "DELETE") : [];
    });
  /** À appeler droit dans le clic : Safari n'accepte la demande que là. */
  const add = (body: object) =>
    run(async () => {
      const endpoint = await ensureDevice();
      return endpoint ? postJson<T[]>(api, { endpoint, ...body }) : alerts;
    });
  return { state, alerts, busy, error, add, cancel };
}
export const useAlerts = (key?: string) => useDeviceAlerts<ActiveDepart>("/api/depart-alerts", failure, key);
export const when = (t: string | number) => {
  const iso = new Date(t).toISOString();
  return [dayOf(iso), time(iso)].filter(Boolean).join(" ");
};

/** « Me prévenir » : notifications avant le départ de ce trajet, sur cet appareil. */
export default function DepartAlert({ trip }: { trip: Trip }) {
  const { state, alerts, busy, error, add, cancel } = useAlerts(trip.id);
  const now = useNow();
  const depart = departOf(trip);
  const on = alerts.find((a) => sameDepart(a, depart));
  // L'alerte garde le chemin d'où elle a été demandée ; le bus, lui, est à l'heure affichée.
  const start = on?.follows && depart.follows ? Date.parse(trip.start) + depart.lead - on.lead : Date.parse((on ?? trip).start);
  const left = start - now;
  if (!on && (left < 60_000 || state === undefined || state === "unsupported")) return null;

  return (
    <div>
      {!on && (state === "install" || state === "denied") ? (
        <p>
          {state === "install" ? "Pour être prévenu du départ, installez d'abord l'application" : "Pour être prévenu du départ, autorisez d'abord les notifications"} :{" "}
          <a className={textLink} href={href("compte")}>voir comment</a>.
        </p>
      ) : (
        <button type="button" className={`${secondary} w-full`} disabled={busy} onClick={on ? () => cancel(on.id) : () => add(depart)}>
          <Icon name={on ? "close" : "cloche"} />{on ? "Annuler l'alerte de départ" : "Me prévenir du départ"}
        </button>
      )}
      <p role="status" className="mt-1 text-sm text-ardoise empty:hidden">
        {on && (left <= 0
          ? "Alerte activée : nous vous préviendrons si votre trajet est compromis."
          : `Alerte activée : ${left > 10 * 60_000 ? "10 min avant, puis au moment de partir" : "au moment de partir"}, vers ${when(start)}${on.follows ? ", selon l'avance ou le retard du bus" : ""}.`)}
      </p>
      {error && <p role="alert" className="mt-1 text-sm text-vide">{error}</p>}
    </div>
  );
}
