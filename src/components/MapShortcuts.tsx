import { useState } from "react";
import { nearest } from "../../shared/bikes.ts";
import type { BikeStation, Stop } from "../lib/api.ts";
import { useFavorites, useSavedPlaces, useUsername } from "../lib/favorites.ts";
import { locate, locateError } from "../lib/geolocate.ts";
import { foundSaved } from "../lib/places.ts";
import { go, href } from "../lib/route.ts";
import { tripNow } from "../lib/trips.ts";
import { bikeLevel, Icon, Star } from "./ui.tsx";

const INK = { unknown: "text-ardoise", empty: "text-vide", low: "text-peu", ok: "text-bien" };

/**
 * « Je suis dans un bus », le vélo le plus proche, les trajets vers Maison et Travail, et les favoris.
 * Sans conteneur, comme `Finder` : la colonne de la carte place chaque élément.
 */
export default function MapShortcuts({ stops, bikes }: { stops: Stop[]; bikes: BikeStation[] }) {
  const fav = useFavorites();
  const mine = foundSaved(useSavedPlaces());
  const unset = Boolean(useUsername()) && !mine.length;
  const chip = "flex min-h-11 shrink-0 items-center gap-1.5 rounded-md bg-surface px-3 font-semibold shadow-flottant hover:bg-azur-50";
  // Sur téléphone, sur la même ligne que les boutons de la carte ; écran étroit : « Je suis dans un bus » sur deux lignes dans son bouton, puis sans icône.
  const action = `${chip} text-balance max-md:gap-1 max-md:px-2 max-md:text-sm max-md:leading-tight`;
  const favStops = fav.stops.flatMap((c) => stops.find((s) => s.code === c) ?? []);
  const favBikes = fav.bikes.flatMap((c) => bikes.find((s) => s.code === c) ?? []);
  const [near, setNear] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  // Deux vélos au moins : le dernier part souvent avant qu'on arrive. La position reste dans le navigateur.
  const findBike = () => {
    setNear({ busy: true, error: null });
    locate().then(({ coords }) => {
      const [best] = nearest(bikes, { lat: coords.latitude, lng: coords.longitude }, (s) => (s.available ?? 0) >= 2);
      setNear({ busy: false, error: best ? null : "Aucune station n'a au moins 2 vélos en ce moment." });
      if (best) go("carte", "velo", best.s.code);
    }).catch((e) => setNear({ busy: false, error: locateError(e) }));
  };
  return (
    <>
      <div className="mt-2 mr-[6.5rem] flex w-fit gap-2 md:mr-0">
        <a className={`${action} max-md:shrink`} href={href("carte", "ici")}><Icon name="bus" className="size-5 text-ardoise max-[374px]:hidden" />Je suis dans un bus</a>
        <button type="button" className={action} disabled={near.busy || !bikes.length} onClick={findBike}>
          <Icon name="velos" className={`size-5 text-ardoise ${near.busy ? "animate-pulse" : ""}`} />Vélo proche
        </button>
      </div>
      {near.error && <p role="alert" className="mt-2 w-fit rounded-md bg-surface px-3 py-2 text-vide shadow-flottant">{near.error}</p>}
      {(favStops.length + favBikes.length + mine.length > 0 || unset) && (
        // Sur téléphone, défile d'un bord à l'autre de l'écran ; marges intérieures : sinon le défilement coupe les ombres.
        <nav aria-label="Raccourcis" className="-mx-3 flex gap-2 overflow-x-auto px-3 pt-2 pb-4 [scrollbar-width:none] scroll-px-3 md:flex-wrap">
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
