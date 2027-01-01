import { useState } from "react";
import { native } from "../lib/native.ts";
import type { Permission } from "../lib/tracking.ts";
import { secondary } from "./ui.tsx";

const POSITION = "l'application ne peut ni montrer l'heure du bus en direct, ni vous prévenir avant d'en descendre, ni confirmer le trajet.";
const ALERTS = "l'application ne peut vous prévenir ni du départ, ni du retard du bus, ni de la descente.";

/**
 * Dans l'application : les accords qui manquent. Pas encore demandé, `ask` montre la demande du téléphone. Refusé, l'iPhone ne la
 * montre plus : il reste ses réglages.
 */
export default function Access({ position = "granted", alerts, ask }: { position?: Permission; alerts: Permission; ask: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const all = [position, alerts];
  return (
    <>
      <div role="status" className="space-y-1 empty:hidden">
        {position === "ask" && <p><b>Position pas encore autorisée.</b> Sans elle, {POSITION}</p>}
        {alerts === "ask" && <p><b>Notifications pas encore autorisées.</b> Sans elles, {ALERTS}</p>}
      </div>
      {all.includes("ask") && (
        <button type="button" className={`${secondary} my-2 w-full`} disabled={busy} onClick={() => { setBusy(true); ask().finally(() => setBusy(false)); }}>
          {all.every((p) => p === "ask") ? "Autoriser la position et les notifications" : position === "ask" ? "Autoriser la position" : "Autoriser les notifications"}
        </button>
      )}
      <div role="alert" className="space-y-1 text-vide empty:hidden">
        {position === "refused" && <p><b>Position refusée, ou coupée sur le téléphone.</b> Sans elle, {POSITION}</p>}
        {alerts === "refused" && <p><b>Notifications refusées.</b> Sans elles, {ALERTS}</p>}
      </div>
      {all.includes("refused") && (
        <>
          <p className="mt-1">Vous pouvez changer ce choix dans les réglages du téléphone.</p>
          <button type="button" className={`${secondary} mt-2 w-full`} onClick={() => native?.position?.openSettings()}>Ouvrir les réglages</button>
        </>
      )}
    </>
  );
}
