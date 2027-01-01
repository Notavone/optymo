import { useNow } from "../lib/api.ts";
import { useFollowed } from "../lib/followed.ts";
import { native } from "../lib/native.ts";
import type { Proof } from "../lib/proof.ts";
import { useTracking } from "../lib/tracking.ts";
import { Icon, secondary } from "./ui.tsx";

/** Dans l'application : ce que fait la position pendant le trajet suivi, avec ou sans compte. */
function Tracking() {
  const { state, alerts } = useTracking();
  const early = Date.parse(useFollowed()?.start ?? "") > useNow();
  const blocked = state === "refused" ? "Position refusée ou désactivée : l'application ne peut ni montrer l'heure du bus en direct, ni vous prévenir avant d'en descendre, ni confirmer le trajet."
    : alerts ? null : "Notifications refusées : l'application ne peut vous prévenir ni du départ, ni de la descente du bus.";
  return (
    <>
      {state === "on" && <p role="status">Position suivie, même écran éteint. Elle ne quitte pas le téléphone.{alerts && " L'application vous préviendra du départ, puis avant de descendre du bus."}</p>}
      {state === "off" && early && <p role="status">{alerts && "Vous serez prévenu du départ. "}Ouvrez l'application dans la demi-heure qui le précède : elle montrera l'heure du bus en direct et suivra votre position, même écran éteint.</p>}
      {blocked && (
        <>
          <p role="alert" className="mt-1 text-vide first:mt-0">{blocked}</p>
          <button type="button" className={`${secondary} mt-2 w-full`} onClick={() => native?.position?.openSettings()}>Ouvrir les réglages</button>
        </>
      )}
    </>
  );
}

/** Trajet suivi : où en est sa confirmation pour le Lignodex, et comment l'obtenir. */
export default function TripProof({ proof: { on, done, total, waiting, begun, busy, error, ask } }: { proof: Proof }) {
  if (on && done === total) return <p role="status" className="mb-3 flex items-center gap-1.5 font-semibold text-bien"><Icon name="check" className="size-4" />Trajet confirmé pour votre Lignodex</p>;
  const some = done > 0 && <b>{done} étape{done > 1 ? "s" : ""} sur {total} confirmée{done > 1 ? "s" : ""}. </b>;
  if (native) return <div className="mb-3 rounded-md bg-brume px-3 py-2 text-sm empty:hidden">{on && some}<Tracking /></div>;
  if (!on) return null;
  return (
    <div className="mb-3 rounded-md bg-brume px-3 py-2 text-sm">
      <p role="status">
        {some}
        {begun ? "Position lue. Rouvrez le site à la descente du bus ou au retour du vélo pour confirmer cette étape."
          : "Pour qu'il compte dans votre Lignodex, ouvrez le site en montant et en descendant du bus, ou en prenant et en rendant le vélo. Votre position confirme le trajet et ne quitte pas l'appareil."}
      </p>
      {error && <p role="alert" className="mt-1 text-vide">{error}</p>}
      {waiting && (
        <button type="button" className={`${secondary} mt-2 w-full`} disabled={busy} onClick={() => ask()}>
          <Icon name="position" className="size-5" />{busy ? "Recherche…" : "Confirmer ma position"}
        </button>
      )}
    </div>
  );
}
