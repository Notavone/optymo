import { useSyncExternalStore } from "react";
import { createListeners } from "./api.ts";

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
const { notify, subscribe } = createListeners();

// Un autre onglet a changé le réglage.
addEventListener("storage", (e) => {
  if (e.key === KEY || e.key === null) { current = read(); notify(); }
});

export function setShowParked(show: boolean) {
  current = show;
  try {
    localStorage.setItem(KEY, show ? "1" : "0");
  } catch {
    // Stockage refusé (navigation privée) : le réglage dure le temps de la visite.
  }
  notify();
}

export const useShowParked = () => useSyncExternalStore(subscribe, () => current);
