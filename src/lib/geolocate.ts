import { useEffect, useState } from "react";
import { onReturn } from "./api.ts";
import { type Coords, native, watchPosition } from "./native.ts";

// Dans l'application, le téléphone donne la position : la page de l'iPhone demanderait l'accord une deuxième fois.
const WAIT_MS = 30_000; // la réponse à la demande d'accord comprise

/** `ask` faux : sans demander l'accord s'il manque, dans l'application (`whileOpen` s'en assure ailleurs). */
export const locate = (ask = true) =>
  new Promise<{ coords: Coords }>((ok, fail) => {
    if (!native?.position) return navigator.geolocation.getCurrentPosition(ok, fail, { enableHighAccuracy: true, timeout: 15_000 });
    const end = () => { clearTimeout(timer); stop(); };
    const timer = setTimeout(() => { end(); fail(new Error("délai dépassé")); }, WAIT_MS);
    const stop = watchPosition((coords) => { end(); ok({ coords }); }, (e) => { end(); fail(e); }, { ask });
  });

export const locateError = (e: unknown) => {
  const { code } = e as { code?: number | string };
  return code === 1 ? "Localisation refusée. Autorisez-la pour ce site dans les réglages du navigateur."
    : code === "NOT_AUTHORIZED" ? "Localisation refusée ou désactivée. Autorisez-la pour Optymouais dans les réglages du téléphone."
    : "Votre position est introuvable.";
};

const EVERY_MS = 20_000;
/**
 * Donne la position à `read` aussitôt, toutes les 20 s et au retour sur le site, tant qu'il est à l'écran et qu'elle est déjà
 * autorisée : elle n'est demandée qu'au clic. Une seule lecture à la fois ; ratée, elle est refaite au tour suivant. Rend de quoi
 * arrêter.
 */
export function whileOpen(read: (c: Coords) => unknown) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const granted = native?.position || (await navigator.permissions?.query({ name: "geolocation" }))?.state === "granted";
      if (!document.hidden && granted) await read((await locate(false)).coords);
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
  const [here, setHere] = useState<Coords | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // Absent hors HTTPS ; un navigateur qui ne sait pas répondre laisse le bouton.
    navigator.permissions?.query({ name: "geolocation" }).then((p) => setGranted(p.state === "granted"), () => {});
  }, []);
  useEffect(() => {
    if (native?.position) {
      return watchPosition(
        (c) => { if (!document.hidden) { setHere(c); setError(null); } },
        (e) => { setHere(null); setError(locateError(e)); },
        { ask: asked > 0 },
      );
    }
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
