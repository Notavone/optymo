import { useSyncExternalStore } from "react";
import { createListeners } from "./api.ts";

/** Réglage oui/non de cet appareil (localStorage), non par défaut. */
export function createSetting(key: string) {
  const read = () => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  };
  let current = read();
  const { notify, subscribe } = createListeners();
  // Un autre onglet a changé le réglage.
  addEventListener("storage", (e) => {
    if (e.key === key || e.key === null) { current = read(); notify(); }
  });
  return {
    set: (on: boolean) => {
      current = on;
      try {
        localStorage.setItem(key, on ? "1" : "0");
      } catch {
        // Stockage refusé (navigation privée) : le réglage dure le temps de la visite.
      }
      notify();
    },
    use: () => useSyncExternalStore(subscribe, () => current),
  };
}
