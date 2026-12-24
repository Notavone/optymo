import { useEffect, useRef, useState } from "react";
import { type Depart, departOf, sameDepart } from "../../shared/depart.ts";
import type { Trip } from "../../shared/trips.ts";
import { HttpError, postJson, time, useNow } from "../lib/api.ts";
import { deviceEndpoint, ensureDevice, useNotifications } from "../lib/notifications.ts";
import { href } from "../lib/route.ts";
import { dayOf } from "../lib/trips.ts";
import { Icon, secondary, textLink } from "./ui.tsx";

const API = "/api/depart-alerts";
const failure = (e: unknown) =>
  !(e instanceof HttpError) ? "Cela n'a pas marché. Vérifiez votre connexion, puis réessayez."
    : e.status === 429 ? "Vous avez déjà 10 alertes de départ. Annulez-en une pour ajouter celle-ci."
    : e.status === 503 ? "Les horaires se chargent. Réessayez dans une minute."
    : "Ce trajet n'est plus valable. Actualisez-le, puis réessayez.";

/** « Me prévenir » : notifications avant le départ de ce trajet, sur cet appareil. */
export default function DepartAlert({ trip }: { trip: Trip }) {
  const state = useNotifications();
  const now = useNow();
  const [alerts, setAlerts] = useState<Depart[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0); // une lecture partie avant un clic ne doit pas en effacer le résultat
  // Le serveur sait ce qui est actif, même après un rechargement. Relu aussi quand les notifications changent.
  useEffect(() => {
    const n = ++latest.current;
    setError(null);
    deviceEndpoint()
      .then((endpoint) => endpoint ? postJson<Depart[]>(`${API}/list`, { endpoint }) : [])
      .then((list) => { if (n === latest.current) setAlerts(list); })
      .catch(() => {}); // sans réseau, ou appareil inconnu du serveur
  }, [trip.id, state]);

  const depart = departOf(trip);
  const on = alerts.some((a) => sameDepart(a, depart));
  const left = Date.parse(trip.start) - now;
  if (!on && (left < 60_000 || state === undefined || state === "unsupported")) return null;

  const run = (job: () => Promise<Depart[]>) => {
    setBusy(true);
    setError(null);
    job().then((list) => { latest.current++; setAlerts(list); }).catch((e) => setError(failure(e))).finally(() => setBusy(false));
  };
  const enable = () =>
    run(async () => {
      const endpoint = await ensureDevice(); // d'abord : Safari n'accepte la demande que dans le clic
      return endpoint ? postJson<Depart[]>(API, { endpoint, ...depart }) : alerts;
    });
  const cancel = () =>
    run(async () => {
      const endpoint = await deviceEndpoint();
      return endpoint ? postJson<Depart[]>(API, { endpoint, ...depart }, "DELETE") : [];
    });
  const at = [dayOf(trip.start), time(trip.start)].filter(Boolean).join(" ");

  return (
    <div>
      {state === "install" || state === "denied" ? (
        <p>
          {state === "install" ? "Pour être prévenu du départ, installez d'abord l'application" : "Pour être prévenu du départ, autorisez d'abord les notifications"} :{" "}
          <a className={textLink} href={href("compte")}>voir comment</a>.
        </p>
      ) : (
        <button type="button" className={`${secondary} w-full`} disabled={busy} onClick={on ? cancel : enable}>
          <Icon name={on ? "close" : "cloche"} />{on ? "Annuler l'alerte de départ" : "Me prévenir du départ"}
        </button>
      )}
      <p role="status" className="mt-1 text-sm text-ardoise empty:hidden">
        {on && (left <= 0
          ? "Alerte activée : nous vous préviendrons si votre trajet est compromis."
          : `Alerte activée : ${left > 10 * 60_000 ? "10 min avant, puis au moment de partir" : "au moment de partir"}, vers ${at}${depart.follows ? ", selon l'avance ou le retard du bus" : ""}.`)}
      </p>
      {error && <p role="alert" className="mt-1 text-sm text-vide">{error}</p>}
    </div>
  );
}
