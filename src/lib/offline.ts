import { useEffect } from "react";
import type { Departures } from "../../shared/departures.ts";
import { getJson, onReturn, store, stored } from "./api.ts";
import { useFavorites } from "./favorites.ts";

// Horaires prévus des arrêts favoris, gardés sur l'appareil (localStorage) pour s'afficher sans réseau, avec leur date.
// Pas dans le service worker : il ne saurait pas dire leur âge.
const KEY = "optymo-horaires";
const MAX_CODES = 20; // par demande, comme au serveur
const CHECK_MS = 3600_000; // le serveur ne renvoie les horaires que si le jour ou l'horaire officiel a changé (ETag)

type Kept = Departures & { at: number };
let kept = stored<Kept>(KEY);
/** Derniers horaires reçus (`at` : heure de leur téléchargement). */
export const keptTimetable = () => kept;

let pending = ""; // arrêts en cours de demande
async function refresh(codes: string[]) {
  if (!codes.length) { // plus de favoris, après une déconnexion par exemple : rien n'en reste sur l'appareil
    pending = "";
    if (kept) store(KEY, kept = null);
    return;
  }
  const key = codes.join();
  const age = Date.now() - (kept?.at ?? 0);
  if (key === pending || (kept && age >= 0 && age < CHECK_MS && codes.every((c) => c in kept!.stops))) return;
  pending = key;
  try {
    const next: Kept = { last: "", stops: {}, at: Date.now() };
    for (let i = 0; i < codes.length; i += MAX_CODES) {
      const { last, stops } = await getJson<Departures>(`/api/timetable?stops=${codes.slice(i, i + MAX_CODES).map(encodeURIComponent).join()}`);
      next.last = next.last && next.last < last ? next.last : last;
      Object.assign(next.stops, stops);
    }
    if (pending !== key) return; // les favoris ont changé entre-temps
    kept = next;
    store(KEY, kept);
  } catch {
    // Sans réseau : les horaires déjà gardés restent, nouvel essai dans 5 min ou au retour sur l'appli.
  } finally {
    if (pending === key) pending = "";
  }
}

/** Tient à jour, tant que le site est ouvert, les horaires gardés des arrêts favoris. */
export function useKeepTimetable() {
  const codes = useFavorites().stops;
  useEffect(() => {
    const check = () => refresh(codes);
    check();
    const id = setInterval(check, 5 * 60_000);
    const off = onReturn(check);
    return () => { clearInterval(id); off(); };
  }, [codes.join()]);
}
