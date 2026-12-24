import { useEffect, useRef, useState } from "react";
import { type ActiveDepart, departOf, sameDepart } from "../../shared/depart.ts";
import type { Trip } from "../../shared/trips.ts";
import { HttpError, postJson, time, useNow } from "../lib/api.ts";
import { deviceEndpoint, ensureDevice, useNotifications } from "../lib/notifications.ts";
import { href } from "../lib/route.ts";
import { dayOf } from "../lib/trips.ts";
import { Icon, secondary, textLink } from "./ui.tsx";

const API = "/api/depart-alerts";
const failure = (e: unknown) =>
  !(e instanceof HttpError) ? "Cela n'a pas marché. Vérifiez votre connexion, puis réessayez."
    : e.status === 429 ? "Vous avez déjà 10 alertes de départ. Annulez-en une dans la page Compte pour ajouter celle-ci."
    : e.status === 503 ? "Les horaires se chargent. Réessayez dans une minute."
    : "Ce trajet n'est plus valable. Actualisez-le, puis réessayez.";

/** Les alertes de départ de cet appareil, relues quand `key` change, et de quoi les changer. */
function useAlerts(key?: string) {
  const state = useNotifications();
  const [alerts, setAlerts] = useState<ActiveDepart[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0); // une lecture partie avant un clic ne doit pas en effacer le résultat
  // Le serveur sait ce qui est actif, même après un rechargement. Relu aussi quand les notifications changent.
  useEffect(() => {
    const n = ++latest.current;
    setError(null);
    deviceEndpoint()
      .then((endpoint) => endpoint ? postJson<ActiveDepart[]>(`${API}/list`, { endpoint }) : [])
      .then((list) => { if (n === latest.current) setAlerts(list); })
      .catch(() => {}); // sans réseau, ou appareil inconnu du serveur
  }, [key, state]);

  const run = (job: () => Promise<ActiveDepart[]>) => {
    setBusy(true);
    setError(null);
    job().then((list) => { latest.current++; setAlerts(list); }).catch((e) => setError(failure(e))).finally(() => setBusy(false));
  };
  const cancel = (id: number) =>
    run(async () => {
      const endpoint = await deviceEndpoint();
      return endpoint ? postJson<ActiveDepart[]>(API, { endpoint, id }, "DELETE") : [];
    });
  return { state, alerts, busy, error, run, cancel };
}
const when = (t: string | number) => {
  const iso = new Date(t).toISOString();
  return [dayOf(iso), time(iso)].filter(Boolean).join(" ");
};

/** « Me prévenir » : notifications avant le départ de ce trajet, sur cet appareil. */
export default function DepartAlert({ trip }: { trip: Trip }) {
  const { state, alerts, busy, error, run, cancel } = useAlerts(trip.id);
  const now = useNow();
  const depart = departOf(trip);
  const on = alerts.find((a) => sameDepart(a, depart));
  // L'alerte garde le chemin d'où elle a été demandée ; le bus, lui, est à l'heure affichée.
  const start = on?.follows && depart.follows ? Date.parse(trip.start) + depart.lead - on.lead : Date.parse((on ?? trip).start);
  const left = start - now;
  if (!on && (left < 60_000 || state === undefined || state === "unsupported")) return null;

  const enable = () =>
    run(async () => {
      const endpoint = await ensureDevice(); // d'abord : Safari n'accepte la demande que dans le clic
      return endpoint ? postJson<ActiveDepart[]>(API, { endpoint, ...depart }) : alerts;
    });

  return (
    <div>
      {!on && (state === "install" || state === "denied") ? (
        <p>
          {state === "install" ? "Pour être prévenu du départ, installez d'abord l'application" : "Pour être prévenu du départ, autorisez d'abord les notifications"} :{" "}
          <a className={textLink} href={href("compte")}>voir comment</a>.
        </p>
      ) : (
        <button type="button" className={`${secondary} w-full`} disabled={busy} onClick={on ? () => cancel(on.id) : enable}>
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

/** Toutes les alertes de départ de cet appareil, pour les annuler même quand leur trajet n'est plus affiché. */
export function DepartList() {
  const { alerts, busy, error, cancel } = useAlerts();
  if (!alerts.length) return null;
  return (
    <div className="mt-4">
      <h3 className="text-lg">Alertes de départ</h3>
      <ul>
        {alerts.map(({ id, start, buses: [bus] }) => {
          const label = bus ? `Ligne ${bus.ligne} de ${when(bus.dep)}, à ${bus.from}` : `Trajet de ${when(start)}`;
          return (
            <li key={id} className="flex items-center justify-between gap-3 border-b border-trait py-2 last:border-0">
              <span>{label}</span>
              <button type="button" className={secondary} disabled={busy} onClick={() => cancel(id)}>Annuler<span className="sr-only"> l'alerte : {label}</span></button>
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="text-sm text-vide">{error}</p>}
    </div>
  );
}
