import { useEffect, useRef } from "react";
import { useBikes } from "../lib/bikes.ts";
import { announce, useGame } from "../lib/game.ts";
import { locate, whileOpen } from "../lib/geolocate.ts";
import { useAutoVisit, visit } from "../lib/visits.ts";

const MAX_SPEED = 3; // m/s, 11 km/h : au-delà, on passe devant en voiture ou en bus. Choisi, pas mesuré.

function Watch() {
  const { username, data: game } = useGame();
  const { data: stations } = useBikes();
  const latest = useRef({ game, stations });
  latest.current = { game, stations };
  const ready = !!game && !!stations;
  useEffect(() => {
    if (!username || !ready) return;
    let closed = false;
    const off = whileOpen(async () => {
      const { coords } = await locate();
      const { game, stations } = latest.current;
      if (closed || !game || !stations || (coords.speed ?? 0) > MAX_SPEED) return;
      const found = await visit(username, game, stations, coords);
      if (!closed && found?.names.length) announce("visite", `Lignodex, trouvé : ${found.names.join(", ")}.`);
    });
    return () => { closed = true; off(); };
  }, [username, ready]);
  return null;
}

/** Sur toutes les pages : trouve seul les lignes et les stations proches, si l'usager l'a choisi dans le Lignodex. */
export default function AutoVisit() {
  return useAutoVisit() ? <Watch /> : null;
}
