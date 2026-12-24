import { useSyncExternalStore } from "react";

export type Theme = "auto" | "clair" | "sombre";

// Réglage de cet appareil (localStorage). Même clé et même règle dans index.html, qui l'applique avant le premier affichage.
const KEY = "optymo-theme";
const system = matchMedia("(prefers-color-scheme: dark)");

function read(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    return v === "clair" || v === "sombre" ? v : "auto";
  } catch {
    return "auto";
  }
}

let current = read();
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

/** Les couleurs suivent `data-theme` (styles.css) : aucun composant n'a besoin de connaître le thème. */
function apply() {
  if (current === "sombre" || (current === "auto" && system.matches)) document.documentElement.dataset.theme = "sombre";
  else delete document.documentElement.dataset.theme;
  listeners.forEach((l) => l());
}

system.addEventListener("change", apply);
// Un autre onglet a changé le réglage.
addEventListener("storage", (e) => {
  if (e.key === KEY || e.key === null) { current = read(); apply(); }
});

export function setTheme(theme: Theme) {
  current = theme;
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    // Stockage refusé (navigation privée) : le réglage dure le temps de la visite.
  }
  apply();
}

export const useTheme = () => useSyncExternalStore(subscribe, () => current);
