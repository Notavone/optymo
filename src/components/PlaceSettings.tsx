import { useEffect, useState } from "react";
import { PLACE_KINDS, type PlaceKind } from "../../shared/trips.ts";
import { type BikeStation, HttpError, usePoll, useStops } from "../lib/api.ts";
import { savePlace, useSavedPlaces, useUsername } from "../lib/favorites.ts";
import { locate, locateError } from "../lib/geolocate.ts";
import { findPlaces, type Found, FOUND_HERE, PLACE_LABELS, useAddresses, usePois } from "../lib/places.ts";
import PlaceList from "./PlaceList.tsx";
import { card, Icon, SearchField, secondary } from "./ui.tsx";

class Refused extends Error {}
export const failure = (e: unknown) =>
  e instanceof Refused ? e.message
    : e instanceof HttpError && e.status === 401 ? "Votre session a expiré. Reconnectez-vous, puis réessayez."
    : e instanceof HttpError && e.status === 409 ? "Le compte a changé dans un autre onglet : rien n'a été modifié."
    : e instanceof HttpError && e.status === 400 ? "Lieu trop loin : les trajets couvrent le Territoire de Belfort et ses abords."
    : "Cela n'a pas marché. Vérifiez votre connexion, puis réessayez.";

/** Le lieu à enregistrer. Une position floue (Wi-Fi, ordinateur) fausserait tous les trajets suivants : 100 m au plus. */
export async function toSave({ place: { nom, at } }: Found) {
  if (at) return { nom, ...at };
  const { coords } = await locate().catch((e) => { throw new Refused(locateError(e)); });
  if (coords.accuracy > 100) throw new Refused("Votre position n'est pas assez précise. Cherchez plutôt l'adresse.");
  return { nom: `Position du ${new Date().toLocaleDateString("fr-FR")}`, lat: coords.latitude, lng: coords.longitude };
}

/** `mine` : lieux du compte, proposés en premier. */
export function PlaceSearch({ label, mine = [], onPick }: { label: string; mine?: Found[]; onPick: (x: Found) => void }) {
  const [q, setQ] = useState("");
  const { data: stops } = useStops();
  const { data: bikes } = usePoll<BikeStation[]>("/api/bikes");
  const pois = usePois(q);
  const local = q.trim() ? findPlaces(q, stops ?? [], bikes ?? [], pois) : [...mine, FOUND_HERE];
  const addresses = useAddresses(q);
  const first = q.trim() ? local[0] ?? addresses.found?.[0] : undefined;
  return (
    <div className="mt-2">
      <SearchField value={q} onChange={setQ} label={label} placeholder="Adresse, lieu ou arrêt"
        onEnter={() => { if (first) onPick(first); }} />
      <PlaceList local={local} addresses={addresses} onPick={onPick} />
    </div>
  );
}

/** Section « Maison et Travail » de la page Compte. */
export default function PlaceSettings() {
  const username = useUsername();
  const places = useSavedPlaces();
  const [editing, setEditing] = useState<PlaceKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Autre compte : la recherche en cours n'est pas pour lui. L'erreur reste, elle dit pourquoi ; une connexion l'efface.
  useEffect(() => { setEditing(null); setBusy(false); }, [username]);
  const signedOut = username === null;
  useEffect(() => { if (!signedOut) setError(null); }, [signedOut]);
  const run = (job: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    job().then(() => setEditing(null)).catch((e) => setError(failure(e))).finally(() => setBusy(false));
  };
  if (username === undefined) return null;
  return (
    <section className={`${card} mt-4`} aria-labelledby="lieux">
      <h2 id="lieux" className="text-2xl">Maison et Travail</h2>
      <p className="mt-1 text-ardoise">
        {username
          ? "Un raccourci sur la carte vous y emmène depuis votre position. Vous seul les voyez."
          : "Avec un compte, enregistrez ces deux lieux pour y aller en un geste, sur tous vos appareils."}
      </p>
      {username && (
        <ul className="mt-2 divide-y divide-trait">
          {PLACE_KINDS.map((kind) => {
            const place = places[kind], label = PLACE_LABELS[kind], open = editing === kind;
            return (
              <li key={kind} className="py-3">
                <div className="flex items-center gap-3">
                  <Icon name={kind} className="size-6 text-ardoise" />
                  <p className="min-w-0 break-words">
                    <span className="block leading-tight font-semibold">{label}</span>
                    <span className="text-ardoise" aria-live="polite">{place?.nom ?? "Non défini"}</span>
                  </p>
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" className={secondary} disabled={busy} aria-expanded={open} onClick={() => { setError(null); setEditing(open ? null : kind); }}>
                    {open ? "Annuler" : place ? "Modifier" : "Choisir un lieu"}<span className="sr-only"> : {label}</span>
                  </button>
                  {place && !open && (
                    <button type="button" className={secondary} disabled={busy} onClick={() => run(() => savePlace(username, kind, null))}>
                      Supprimer<span className="sr-only"> : {label}</span>
                    </button>
                  )}
                </div>
                {open && <PlaceSearch label={`Rechercher un lieu pour ${label}`} onPick={(x) => { if (!busy) run(async () => savePlace(username, kind, await toSave(x))); }} />}
              </li>
            );
          })}
        </ul>
      )}
      {busy && <p className="mt-2 text-ardoise" role="status">Enregistrement…</p>}
      {error && <p className="mt-2 text-vide" role="alert">{error}</p>}
    </section>
  );
}
