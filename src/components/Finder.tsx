import { useState } from "react";
import { type BikeStation, norm, type Stop } from "../lib/api.ts";
import { go, href } from "../lib/route.ts";
import { Icon, SearchField } from "./ui.tsx";

/** Recherche d'un arrêt ou d'une station. `onSearching` dit si une recherche est en cours, plutôt que son texte : la carte n'est pas redessinée à chaque lettre. */
export default function Finder({ stops, bikes, onSearching }: { stops: Stop[]; bikes: BikeStation[]; onSearching: (on: boolean) => void }) {
  const [q, setQ] = useState("");
  const search = (v: string) => { setQ(v); onSearching(norm(v.trim()) !== ""); };
  const n = norm(q.trim());
  const found = !n ? [] : [
    ...stops.map((s) => ({ kind: "arret", code: s.code, nom: s.nom, info: "Arrêt de bus" })),
    ...bikes.map((s) => ({ kind: "velo", code: s.code, nom: s.nom, info: s.available === null ? "Station vélo" : `Station vélo, ${s.available} disponibles` })),
  ].filter((x) => norm(x.nom).includes(n))
    .sort((a, b) => Number(norm(b.nom).startsWith(n)) - Number(norm(a.nom).startsWith(n)))
    .slice(0, 8);
  return (
    <>
      <div className="rounded-md shadow-flottant">
        <SearchField value={q} onChange={search} label="Rechercher un arrêt ou une station vélo" placeholder="Arrêt ou station vélo"
          onEnter={() => { if (found[0]) { go("carte", found[0].kind, found[0].code); search(""); } }} />
      </div>
      {n && (
        <ul className="mt-1 overflow-hidden rounded-md bg-white shadow-flottant">
          {found.length === 0 && <li className="p-3 text-ardoise">Aucun arrêt ni station à ce nom.</li>}
          {found.map((x) => (
            <li key={x.kind + x.code}>
              <a href={href("carte", x.kind, x.code)} onClick={() => search("")}
                className="flex min-h-11 items-center gap-3 px-3 py-1.5 -outline-offset-2 hover:bg-azur-50">
                <Icon name={x.kind === "arret" ? "arrets" : "velos"} className="size-5 text-ardoise" />
                <span><span className="block leading-tight font-semibold">{x.nom}</span><span className="text-sm text-ardoise">{x.info}</span></span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
