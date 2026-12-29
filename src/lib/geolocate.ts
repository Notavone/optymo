import { useEffect, useState } from "react";

export const locate = () =>
  new Promise<GeolocationPosition>((ok, fail) =>
    navigator.geolocation.getCurrentPosition(ok, fail, { enableHighAccuracy: true, timeout: 15_000 }));

export const locateError = (e: unknown) =>
  (e as GeolocationPositionError).code === 1
    ? "Localisation refusée. Autorisez-la pour ce site dans les réglages du navigateur."
    : "Votre position est introuvable.";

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
