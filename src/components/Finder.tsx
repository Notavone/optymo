import { useEffect, useState } from "react";
import { type BikeStation, norm, type Stop } from "../lib/api.ts";
import { findPlaces, type Found, type Place, placeKey, useAddresses, usePois } from "../lib/places.ts";
import { href } from "../lib/route.ts";
import PlaceList from "./PlaceList.tsx";
import { Icon, SearchField } from "./ui.tsx";

/** Un arrêt ou une station s'ouvre, un lieu ou une adresse devient l'arrivée d'un trajet. */
const open = (x: Found) => x.kind === "adresse" || x.kind === "lieu" ? href("carte", "trajet", "ici", placeKey(x.place)) : href("carte", x.kind, x.code);

/**
 * Recherche d'un arrêt, d'une station, d'un lieu ou d'une adresse. `onSearching` dit si une recherche est en cours, plutôt que son texte :
 * la carte n'est pas redessinée à chaque lettre. `goal` : arrivée proposée par « Itinéraire », le lieu ouvert.
 */
export default function Finder({ stops, bikes, goal, onSearching }: {
  stops: Stop[]; bikes: BikeStation[]; goal: Place | null; onSearching: (on: boolean) => void;
}) {
  const [q, setQ] = useState("");
  useEffect(() => () => onSearching(false), [onSearching]); // page quittée pendant une frappe (bouton Retour)
  const search = (v: string) => { setQ(v); onSearching(norm(v.trim()) !== ""); };
  const local = findPlaces(q, stops, bikes, usePois(q));
  const addresses = useAddresses(q);
  const first = local[0] ?? addresses.found?.[0];
  return (
    <>
      <div className="flex gap-2">
        <div className="min-w-0 flex-1 rounded-md shadow-flottant">
          <SearchField value={q} onChange={search} label="Rechercher un lieu, un arrêt, une station vélo ou une adresse" placeholder="Lieu, arrêt ou adresse"
            onEnter={() => { if (first) { location.hash = open(first); search(""); } }} />
        </div>
        <a href={href("carte", "trajet", "ici", placeKey(goal))} onClick={() => search("")}
          className="flex min-h-11 items-center gap-1.5 rounded-md bg-azur-600 px-3 font-semibold text-white shadow-flottant hover:bg-azur-survol">
          <Icon name="itineraire" />Itinéraire
        </a>
      </div>
      {q.trim() && <PlaceList local={local} addresses={addresses} to={open} onPick={() => search("")} />}
    </>
  );
}
