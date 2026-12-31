import { useSyncExternalStore } from "react";

export const TABS = { carte: "Carte", arrets: "Arrêts", velos: "Vélos", donnees: "Données", compte: "Compte" } as const;
export type Tab = keyof typeof TABS;

/**
 * La page affichée est dans l'adresse : le bouton Retour marche et un lien s'envoie.
 *   #/carte, #/carte/arret/<code>[/<bus suivi>], #/carte/bus/<véhicule>, #/carte/velo/<station>
 *   #/carte/ici (trouver le bus où l'on est)
 *   #/carte/trajet/<départ>/<arrivée>[/<options>[/<trajet>[/<clé>]]] (lieux : voir places.ts, options et clé, celle d'un
 *     trajet partagé : voir trips.ts)
 *   #/arrets[/<code>]   #/velos[/station/<code>]   #/velos/signaler[/<numéro>]   #/donnees
 *   #/compte[/inscription]   #/compte/lignes (section des lignes favorites, ouverte par leurs alertes)
 *   #/compte/trajets (section des trajets réguliers)   #/compte/championnats   #/compte/lignodex[/velos]
 */
export const href = (tab: Tab, ...parts: string[]) => `#/${[tab, ...parts].map(encodeURIComponent).join("/")}`;
export const go = (tab: Tab, ...parts: string[]) => { location.hash = href(tab, ...parts); };

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const subscribe = (cb: () => void) => {
  addEventListener("hashchange", cb);
  return () => removeEventListener("hashchange", cb);
};

export function useRoute(): { tab: Tab; parts: string[] } {
  const hash = useSyncExternalStore(subscribe, () => location.hash);
  const [tab, ...parts] = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decode);
  return Object.hasOwn(TABS, tab ?? "") ? { tab: tab as Tab, parts } : { tab: "carte", parts: [] };
}
