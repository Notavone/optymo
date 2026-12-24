import { useSyncExternalStore } from "react";
import { onReturn } from "./api.ts";

// Nouvelle version du site : public/sw.js la télécharge en entier pendant que celle-ci sert, puis redémarrer suffit.
let ready = false;
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
/** Une autre version est prête sur l'appareil. */
export const useUpdateReady = () => useSyncExternalStore(subscribe, () => ready);

export const restart = () => location.reload();

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  const { serviceWorker } = navigator;
  serviceWorker.addEventListener("message", ({ data }: MessageEvent<{ assets?: string[] }>) => {
    if (!data?.assets) return;
    // Comparée aux fichiers de cette page, pas à la copie gardée : celle-ci a pu être remplacée depuis l'ouverture.
    ready = data.assets.some((url) => !document.querySelector(`[src="${url}"], [href="${url}"]`));
    listeners.forEach((l) => l());
  });
  serviceWorker.startMessages();
  const check = () => serviceWorker.controller?.postMessage("mise-a-jour");
  check();
  onReturn(check); // une appli laissée ouverte n'est pas rechargée pendant des jours
}
