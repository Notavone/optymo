import type { Found } from "../lib/places.ts";
import { Icon } from "./ui.tsx";

const ICONS = { ici: "recentrer", arret: "arrets", velo: "velos", adresse: "lieu" } as const;

/** Lieux trouvés pour une frappe : `local` (arrêts et stations) puis les adresses de l'IGN. `to` : où mène chacun. */
export default function PlaceList({ local, addresses, to, onPick }: {
  local: Found[]; addresses: { found: Found[] | null; failed: boolean }; to: (x: Found) => string; onPick: () => void;
}) {
  const { found, failed } = addresses;
  const all = [...local, ...(found ?? [])];
  return (
    // Garder le champ actif pendant le clic : le quitter fermerait la liste avant que le lien ne soit suivi.
    <ul onMouseDown={(e) => e.preventDefault()} className="mt-1 max-h-[min(26rem,60dvh)] overflow-y-auto rounded-md bg-surface shadow-flottant">
      {all.map((x) => (
        <li key={x.kind + x.code}>
          <a href={to(x)} onClick={onPick} className="flex min-h-11 items-center gap-3 px-3 py-1.5 -outline-offset-2 hover:bg-azur-50">
            <Icon name={ICONS[x.kind]} className="size-5 text-ardoise" />
            <span><span className="block leading-tight font-semibold">{x.place.nom}</span><span className="text-sm text-ardoise">{x.info}</span></span>
          </a>
        </li>
      ))}
      {found === null && <li role="status" className="p-3 text-ardoise">Recherche des adresses…</li>}
      {failed && <li role="alert" className="p-3 text-ardoise">Adresses indisponibles pour le moment.</li>}
      {!all.length && found && !failed && <li className="p-3 text-ardoise">Aucun arrêt, station ni adresse à ce nom.</li>}
    </ul>
  );
}
