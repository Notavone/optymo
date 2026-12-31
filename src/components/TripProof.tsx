import type { Proof } from "../lib/proof.ts";
import { Icon, secondary } from "./ui.tsx";

/** Trajet suivi : où en est sa confirmation pour le Lignodex, et comment l'obtenir. */
export default function TripProof({ proof: { on, done, total, waiting, begun, busy, error, ask } }: { proof: Proof }) {
  if (!on) return null;
  if (done === total) return <p role="status" className="mb-3 flex items-center gap-1.5 font-semibold text-bien"><Icon name="check" className="size-4" />Trajet confirmé pour votre Lignodex</p>;
  return (
    <div className="mb-3 rounded-md bg-brume px-3 py-2 text-sm">
      <p role="status">
        {done > 0 && <b>{done} étape{done > 1 ? "s" : ""} sur {total} confirmée{done > 1 ? "s" : ""}. </b>}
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
