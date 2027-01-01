import { useEffect, useState } from "react";
import { onReturn } from "./api.ts";

export const locate = () =>
  new Promise<GeolocationPosition>((ok, fail) =>
    navigator.geolocation.getCurrentPosition(ok, fail, { enableHighAccuracy: true, timeout: 15_000 }));

export const locateError = (e: unknown) =>
  (e as GeolocationPositionError).code === 1
    ? "Localisation refusée. Autorisez-la pour ce site dans les réglages du navigateur."
    : "Votre position est introuvable.";

const EVERY_MS = 20_000;
/**
 * Appelle `read` aussitôt, toutes les 20 s et au retour sur le site, tant qu'il est à l'écran et que la position est déjà autorisée :
 * elle n'est demandée qu'au clic. Une seule lecture à la fois ; ratée, elle est refaite au tour suivant. Rend de quoi arrêter.
 */
export function whileOpen(read: () => Promise<unknown>) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const p = await navigator.permissions?.query({ name: "geolocation" });
      if (!document.hidden && p?.state === "granted") await read();
    } catch { /* refaite au tour suivant */ } finally { busy = false; }
  };
  tick();
  const timer = setInterval(tick, EVERY_MS), off = onReturn(tick);
  return () => { clearInterval(timer); off(); };
}

/**
 * Position de l'appareil, suivie tant que la page est ouverte ; elle ne quitte pas le navigateur.
 * Suivie d'emblée si elle est déjà autorisée, sinon à partir de `ask`, pour ne pas la demander à l'ouverture du site.
 * `asked` : nombre de demandes ; `error` : seulement après une demande restée sans position.
 */
export function useHere() {
  const [granted, setGranted] = useState(false);
  const [asked, setAsked] = useState(0);
  const [here, setHere] = useState<GeolocationCoordinates | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // Absent hors HTTPS ; un navigateur qui ne sait pas répondre laisse le bouton.
    navigator.permissions?.query({ name: "geolocation" }).then((p) => setGranted(p.state === "granted"), () => {});
  }, []);
  useEffect(() => {
    if (!granted && !asked) return;
    const id = navigator.geolocation.watchPosition(
      ({ coords }) => { setHere(coords); setError(null); },
      (e) => {
        if (e.code !== 3) setHere(null); // délai dépassé : la dernière position reste la bonne si l'appareil ne bouge pas
        setError(locateError(e));
      },
      { enableHighAccuracy: true, timeout: 15_000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [granted, asked]);
  return { here, asked, error: asked && !here ? error : null, ask: () => { setError(null); setAsked((n) => n + 1); } };
}
