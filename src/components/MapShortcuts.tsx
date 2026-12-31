import type { BikeStation, Stop } from "../lib/api.ts";
import { useFavorites, useSavedPlaces, useUsername } from "../lib/favorites.ts";
import { foundSaved } from "../lib/places.ts";
import { href } from "../lib/route.ts";
import { tripNow } from "../lib/trips.ts";
import { bikeLevel, Icon, Star } from "./ui.tsx";

const INK = { unknown: "text-ardoise", empty: "text-vide", low: "text-peu", ok: "text-bien" };

/**
 * « Je suis dans un bus », les trajets vers Maison et Travail, et les favoris.
 * Sans conteneur, comme `Finder` : la colonne de la carte place chaque élément.
 */
export default function MapShortcuts({ stops, bikes }: { stops: Stop[]; bikes: BikeStation[] }) {
  const fav = useFavorites();
  const mine = foundSaved(useSavedPlaces());
  const unset = Boolean(useUsername()) && !mine.length;
  const chip = "flex min-h-11 shrink-0 items-center gap-1.5 rounded-md bg-surface px-3 font-semibold shadow-flottant hover:bg-azur-50";
  const favStops = fav.stops.flatMap((c) => stops.find((s) => s.code === c) ?? []);
  const favBikes = fav.bikes.flatMap((c) => bikes.find((s) => s.code === c) ?? []);
  return (
    <>
      <a className={`${chip} mt-2 w-fit`} href={href("carte", "ici")}><Icon name="bus" className="size-5 text-ardoise" />Je suis dans un bus</a>
      {(favStops.length + favBikes.length + mine.length > 0 || unset) && (
        <nav aria-label="Raccourcis" className="mt-2 flex gap-2 overflow-x-auto pb-4 [scrollbar-width:none] md:flex-wrap">
          {mine.map(({ kind, place }) => (
            <a key={kind} className={chip} href={tripNow(place)}>
              <Icon name={kind} className="size-5 text-ardoise" /><span className="sr-only">Itinéraire vers </span>{place.nom}
            </a>
          ))}
          {favStops.map((s) => <a key={s.code} className={chip} href={href("carte", "arret", s.code)}><Star on className="size-4" />{s.nom}</a>)}
          {favBikes.map((s) => (
            <a key={s.code} className={chip} href={href("carte", "velo", s.code)}>
              <Star on className="size-4" />{s.nom}
              <span className="flex items-center gap-1 text-sm">
                <Icon name="velos" className={`size-4 ${INK[bikeLevel(s)]}`} />{s.available ?? "?"}
                <span className="sr-only">{s.available === null ? "vélos, pas de relevé récent" : s.available > 1 ? "vélos" : "vélo"}</span>
              </span>
            </a>
          ))}
          {unset && <a className={`${chip} text-ardoise`} href={href("compte")}><Icon name="maison" />Ajouter Maison et Travail</a>}
        </nav>
      )}
    </>
  );
}
