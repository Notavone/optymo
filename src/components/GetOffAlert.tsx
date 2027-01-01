import { useEffect, useState } from "react";
import type { BusLeg } from "../../shared/trips.ts";
import { HttpError, postJson, useNow } from "../lib/api.ts";
import { native } from "../lib/native.ts";
import { deviceEndpoint, ensureDevice, useNotifications } from "../lib/notifications.ts";
import { href } from "../lib/route.ts";
import { secondary, textLink } from "./ui.tsx";

/** `run` : la course du bus, vide si elle est inconnue. `pupitre` : le bus qui la fait, null s'il n'est pas encore trouvé. */
type Alert = { id: number; run: string; pupitre: string | null; stop: { code: string; nom: string }; state: "waiting" | "following" | "lost" };

export const STATE: Record<Alert["state"], string> = {
  waiting: "Elle commencera dès que nous verrons votre bus. Sans suivi en direct, vous ne recevrez pas d'alerte.",
  following: "Votre téléphone vous préviendra un arrêt avant, même verrouillé.",
  lost: "Nous ne voyons plus votre bus : surveillez votre arrêt.",
};
const failure = (e: unknown) => {
  const status = e instanceof HttpError ? e.status : 0;
  return status === 409 || status === 400 ? "Alerte impossible : nous ne pouvons pas suivre ce bus jusqu'à cet arrêt."
    : status === 429 ? "Trop d'alertes en cours sur cet appareil. Annulez-en une."
    : "Cela n'a pas marché. Vérifiez votre connexion, puis réessayez.";
};

/** Alertes de descente de cet appareil, relues toutes les 15 s et au retour sur l'appli ; null : pas encore su. */
export function useAlerts() {
  const [alerts, setAlerts] = useState<Alert[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const tick = useNow(15_000);
  useEffect(() => {
    if (busy) return;
    let closed = false; // une liste demandée avant un clic ne doit pas effacer son effet
    deviceEndpoint()
      .then((endpoint) => endpoint ? postJson<Alert[]>("/api/push/descente/liste", { endpoint }) : [])
      .then((a) => { if (!closed) setAlerts(a); })
      .catch(() => { if (!closed) setAlerts((a) => a ?? []); });
    return () => { closed = true; };
  }, [tick, busy]);
  const run = (job: () => Promise<string | null>) => {
    setBusy(true);
    setMessage(null);
    job().then((text) => setMessage(text === null ? null : { text, error: false }))
      .catch((e) => setMessage({ text: failure(e), error: true })).finally(() => setBusy(false));
  };
  return {
    alerts, busy, message,
    add: (target: object, active: (a: Alert) => boolean) => run(async () => {
      const endpoint = await ensureDevice(); // sans `await` avant : elle demande l'autorisation
      if (!endpoint) return "Autorisation non accordée : pas d'alerte possible.";
      const list = await postJson<Alert[]>("/api/push/descente", { endpoint, ...target });
      setAlerts(list);
      return list.some(active) ? null : "Votre arrêt est tout proche : l'alerte vient de partir.";
    }),
    cancel: ({ id }: Alert) => run(async () => {
      setAlerts(await postJson<Alert[]>("/api/push/descente/annuler", { endpoint: await deviceEndpoint(), id }));
      return null;
    }),
  };
}

function Active({ alert, busy, cancel }: { alert: Alert; busy: boolean; cancel: (a: Alert) => void }) {
  return (
    <>
      <p role="status">
        <b className="block">Alerte de descente activée : {alert.stop.nom}</b>
        <span className={`text-sm ${alert.state === "lost" ? "font-semibold text-vide" : "text-ardoise"}`}>{STATE[alert.state]}</span>
      </p>
      <button type="button" className={`${secondary} mt-2 w-full`} disabled={busy} onClick={() => cancel(alert)}>Annuler l'alerte</button>
    </>
  );
}

function Message({ of }: { of: { text: string; error: boolean } | null }) {
  return of && <p className={`mt-2 text-sm ${of.error ? "text-vide" : "text-ardoise"}`} role={of.error ? "alert" : "status"}>{of.text}</p>;
}

/** Notifications impossibles ici : la page Compte dit pourquoi et quoi faire. L'application prévient elle-même (tracking.ts). */
const Blocked = () => (
  <p className="text-sm text-ardoise">
    {native ? "L'application vous prévient avant de descendre quand vous suivez un trajet."
      : <>Pour être averti avant de descendre, <a className={textLink} href={href("compte")}>activez les notifications</a>.</>}
  </p>
);
const blocked = (state: ReturnType<typeof useNotifications>) => state === "unsupported" || state === "install" || state === "denied";

/** Sur l'étape en bus d'un trajet. */
export function LegAlert({ leg }: { leg: BusLeg }) {
  const state = useNotifications();
  const { alerts, busy, message, add, cancel } = useAlerts();
  const over = Date.parse(leg.end) < useNow();
  const mine = (a: Alert) => a.run === `${leg.run.id}|${leg.run.midnight}`;
  const alert = alerts?.find(mine);
  if (over && !alert) return null; // bus en retard : l'alerte en cours reste visible, et annulable
  return (
    <div className="mt-2 rounded-md bg-brume p-3">
      {alert ? <Active alert={alert} busy={busy} cancel={cancel} /> : blocked(state) ? <Blocked /> : (
        <>
          <button type="button" className={`${secondary} w-full`} disabled={busy || !alerts} onClick={() => add({ run: leg.run }, mine)}>M'avertir avant de descendre</button>
          <p className="mt-2 text-sm text-ardoise">
            {leg.pupitre ? "Un arrêt avant, même téléphone verrouillé, tant que nous suivons le bus en direct."
              : "Ce bus n'est pas encore suivi en direct. S'il ne l'est jamais, vous ne recevrez pas d'alerte."}
          </p>
        </>
      )}
      <Message of={message} />
    </div>
  );
}

/** Dans le panneau d'un bus : `stops`, les arrêts devant lui. */
export function BusAlert({ bus, stops }: { bus: string; stops: { code: string; nom: string }[] }) {
  const state = useNotifications();
  const { alerts, busy, message, add, cancel } = useAlerts();
  const [picked, setPicked] = useState("");
  const code = stops.some((s) => s.code === picked) ? picked : ""; // dépassé entre-temps
  const mine = (a: Alert) => a.pupitre === bus;
  const alert = alerts?.find(mine);
  return (
    <div className="rounded-md bg-brume p-3">
      {alert ? <Active alert={alert} busy={busy} cancel={cancel} /> : blocked(state) ? <Blocked /> : (
        <>
          <label className="block font-semibold" htmlFor="descente">Vous êtes dans ce bus ? Où descendez-vous ?</label>
          <select id="descente" value={code} onChange={(e) => setPicked(e.target.value)}
            className="mt-2 h-11 w-full rounded-md border border-trait bg-surface px-3 font-semibold">
            <option value="">Choisir un arrêt</option>
            {stops.map((s) => <option key={s.code} value={s.code}>{s.nom}</option>)}
          </select>
          <button type="button" className={`${secondary} mt-2 w-full`} disabled={busy || !alerts || !code}
            onClick={() => add({ pupitre: bus, stop: code }, mine)}>M'avertir avant cet arrêt</button>
          <p className="mt-2 text-sm text-ardoise">Un arrêt avant, même téléphone verrouillé, tant que nous suivons le bus en direct.</p>
        </>
      )}
      <Message of={message} />
    </div>
  );
}
