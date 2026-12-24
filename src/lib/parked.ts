import { useSyncExternalStore } from "react";

// Réglage de cet appareil (localStorage) : montrer aussi les bus garés dans un dépôt.
const KEY = "optymo-parked";

function read() {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

let current = read();
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

// Un autre onglet a changé le réglage.
addEventListener("storage", (e) => {
  if (e.key === KEY || e.key === null) { current = read(); listeners.forEach((l) => l()); }
});

export function setShowParked(show: boolean) {
  current = show;
  try {
    localStorage.setItem(KEY, show ? "1" : "0");
  } catch {
    // Stockage refusé (navigation privée) : le réglage dure le temps de la visite.
  }
  listeners.forEach((l) => l());
}

export const useShowParked = () => useSyncExternalStore(subscribe, () => current);
