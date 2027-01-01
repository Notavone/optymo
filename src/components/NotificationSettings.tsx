import { useState } from "react";
import { HttpError } from "../lib/api.ts";
import { native } from "../lib/native.ts";
import { disableDevice, ensureDevice, isIos, testDevice, useNotifications } from "../lib/notifications.ts";
import { askAlerts, useTracking } from "../lib/tracking.ts";
import Access from "./Access.tsx";
import { card, primary, secondary } from "./ui.tsx";

const failure = (e: unknown) =>
  e instanceof HttpError && e.status === 429
    ? "Trop d'essais. Réessayez dans 15 minutes."
    : "Cela n'a pas marché. Vérifiez votre connexion, puis réessayez.";

/** Section « Notifications » de la page Compte, avec ou sans compte. */
export default function NotificationSettings() {
  const state = useNotifications();
  const { alerts } = useTracking();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const run = (job: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    setInfo(null);
    job().then(setInfo).catch((e) => setError(failure(e))).finally(() => setBusy(false));
  };
  const enable = () =>
    run(async () => await ensureDevice() ? null : "Autorisation non accordée : les notifications restent désactivées.");
  const test = () =>
    run(async () => {
      await testDevice();
      return "Notification envoyée : elle s'affiche dans quelques secondes. Sinon, vérifiez que votre appareil n'est pas en mode silencieux ou « Ne pas déranger ».";
    });
  const disable = () => run(async () => { await disableDevice(); return null; });

  return (
    <section className={`${card} mt-4`} aria-labelledby="notifications">
      <h2 id="notifications" className="text-2xl">Notifications</h2>
      <p className="mt-1 text-ardoise">
        {native ? "Quand vous suivez un trajet, l'application vous prévient du départ, du retard du bus, puis avant d'en descendre."
          : "Recevez les alertes d'Optymouais sur cet appareil, même quand l'application est fermée. Un compte n'est pas nécessaire."}
      </p>
      {native && <div className="mt-3 empty:hidden"><Access alerts={alerts} ask={askAlerts} /></div>}

      <div className="mt-4">
        {state === undefined && <p className="text-ardoise" role="status">Vérification…</p>}
        {state === "unsupported" && (
          <p>
            {native
              ? `Les autres alertes (trajets réguliers, station de vélos, lignes perturbées) viennent du site : ouvrez Optymouais dans votre navigateur${isIos ? ", ajoutez-le à l'écran d'accueil" : ""} et activez-y les notifications.`
              : import.meta.env.DEV
              ? "Indisponibles avec « npm run dev », sans service worker : utilisez le site construit."
              : isIos
              ? "Elles demandent iOS 16.4 ou plus récent. Mettez à jour votre appareil dans Réglages, Général, Mise à jour logicielle."
              : "Ce navigateur ne peut pas recevoir de notifications. Essayez avec une version récente de Chrome, Edge, Firefox ou Safari."}
          </p>
        )}
        {state === "install" && (
          <>
            <p className="font-semibold">Sur iPhone et iPad, ajoutez d'abord Optymouais à l'écran d'accueil :</p>
            <ol className="mt-2 list-decimal space-y-2 pl-5">
              <li>Touchez le bouton Partager du navigateur (un carré avec une flèche vers le haut).</li>
              <li>Choisissez «&nbsp;Sur l'écran d'accueil&nbsp;», puis «&nbsp;Ajouter&nbsp;».</li>
              <li>Ouvrez Optymouais depuis sa nouvelle icône, puis revenez sur cette page Compte pour activer les notifications.</li>
            </ol>
          </>
        )}
        {state === "denied" && (
          <>
            <p className="font-semibold">Les notifications sont bloquées pour ce site.</p>
            <p className="mt-1">
              {isIos
                ? "Pour les autoriser, ouvrez Réglages, Notifications, Optymouais, puis activez « Autoriser les notifications »."
                : "Pour les autoriser, touchez l'icône à gauche de l'adresse du site, ouvrez les autorisations, puis autorisez les notifications. Si l'application est installée, passez par les réglages de votre appareil."}
              {" "}Revenez ensuite sur cette page.
            </p>
          </>
        )}
        {state === "off" && <button type="button" className={`${primary} w-full`} disabled={busy} onClick={enable}>Activer les notifications</button>}
        {state === "on" && (
          <>
            <p className="font-semibold">Activées sur cet appareil.</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className={secondary} disabled={busy} onClick={test}>Envoyer un essai</button>
              <button type="button" className={secondary} disabled={busy} onClick={disable}>Désactiver</button>
            </div>
          </>
        )}
      </div>
      <p className="mt-3 text-ardoise empty:hidden" role="status">{info}</p>
      {error && <p className="mt-3 text-vide" role="alert">{error}</p>}
    </section>
  );
}
