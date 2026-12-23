import { useEffect, useState } from "react";
import { busesAround } from "../../shared/busTrack.ts";
import { type Bus, getJson } from "../lib/api.ts";
import { href } from "../lib/route.ts";
import { type Colors, LineBadge, secondary } from "./ui.tsx";

const MAX_ACCURACY_M = 500; // moins précise (ordinateur sans GPS), la position ne dit plus quel bus est proche

const locate = () =>
  new Promise<GeolocationPosition>((ok, fail) =>
    navigator.geolocation.getCurrentPosition(ok, fail, { enableHighAccuracy: true, timeout: 15_000 }));

/** Remplace la page : avec le bouton Retour, on reviendrait ici, qui rouvrirait aussitôt le bus. */
const open = (bus: Bus) => location.replace(href("carte", "bus", bus.pupitre));

/** Cherche le bus où se trouve l'utilisateur : l'ouvre s'il n'y a pas de doute, sinon demande lequel. */
export default function FindBus({ colors }: { colors: Colors }) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ found: { bus: Bus; m: number }[] } | { error: string } | null>(null);
  useEffect(() => {
    let closed = false;
    const search = async () => {
      let coords: GeolocationCoordinates;
      try {
        ({ coords } = await locate());
      } catch (e) {
        return { error: (e as GeolocationPositionError).code === 1
          ? "Localisation refusée. Autorisez-la pour ce site dans les réglages du navigateur."
          : "Votre position est introuvable." };
      }
      if (coords.accuracy > MAX_ACCURACY_M) return { error: "Votre position est trop imprécise pour trouver le bus." };
      try {
        const { found, sure } = busesAround({ lat: coords.latitude, lng: coords.longitude }, coords.accuracy, await getJson<Bus[]>("/api/bus", 13_000));
        if (sure && !closed) open(found[0].bus);
        return found.length ? { found } : { error: "Aucun bus à moins de 500 m de vous." };
      } catch {
        return { error: "Position des bus indisponible." };
      }
    };
    setResult(null);
    search().then((r) => { if (!closed) setResult(r); });
    return () => { closed = true; };
  }, [attempt]);

  if (!result) return <p className="text-ardoise" role="status">Recherche de votre bus…</p>;
  return (
    <div className="space-y-3">
      {"error" in result ? <p className="text-vide" role="alert">{result.error}</p> : (
        <>
          <p role="status">Dans quel bus êtes-vous ?</p>
          <ul className="space-y-2">
            {result.found.map(({ bus, m }) => (
              <li key={bus.pupitre}>
                <button type="button" onClick={() => open(bus)}
                  className="flex min-h-11 w-full items-center gap-3 rounded-md bg-brume px-3 py-2 text-left hover:bg-azur-50">
                  <LineBadge ligne={bus.ligne} colors={colors} />
                  <span className="min-w-0 flex-1 leading-tight font-semibold">{bus.course}</span>
                  <span className="text-sm text-ardoise">à {Math.max(10, Math.round(m / 10) * 10)} m</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <button type="button" className={`${secondary} w-full`} onClick={() => setAttempt((n) => n + 1)}>Réessayer</button>
    </div>
  );
}
