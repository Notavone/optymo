import { setShowParked, useShowParked } from "../lib/parked.ts";
import { card } from "./ui.tsx";

/** Ce que montre la carte : une section de la page Compte, avec ou sans compte. */
export default function MapSettings() {
  const show = useShowParked();
  return (
    <section className={`${card} mt-4`}>
      <h2 className="text-2xl">Carte</h2>
      <p className="mt-1 text-ardoise">Ce choix reste sur cet appareil.</p>
      <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-3">
        <input type="checkbox" checked={show} onChange={(e) => setShowParked(e.target.checked)} className="size-4 shrink-0 accent-azur-600" />
        <span>Afficher les bus garés<span className="text-ardoise">, au dépôt avec leur GPS allumé</span></span>
      </label>
    </section>
  );
}
