import type { Game } from "../../shared/game.ts";
import { onSite, stationsOf } from "../../shared/rides.ts";
import { type BikeStation, type Bus, getJson } from "./api.ts";
import { write } from "./favorites.ts";
import { gameChanged } from "./game.ts";
import type { Coords } from "./native.ts";
import { createSetting } from "./setting.ts";

/** Trouver les lignes et les stations sans rien toucher, tant que le site est à l'écran (`AutoVisit`). */
export const { set: setAutoVisit, use: useAutoVisit } = createSetting("optymo-visites");

/**
 * Ajoute au Lignodex la station et les lignes autour de l'usager. La position est comparée ici : seuls les noms trouvés partent au
 * compte. `names` : ce qui est nouveau ; `around` : y avait-il quelque chose. null si la position est trop imprécise.
 */
export async function visit(username: string, game: Game, stations: BikeStation[], { latitude: lat, longitude: lng, accuracy }: Coords) {
  const near = onSite({ lat, lng, accuracy }, stations, await getJson<Bus[]>("/api/bus", 13_000));
  if (!near) return null;
  const { station, lignes } = near;
  const places = [
    ...lignes.filter((l) => !game.caught.some((c) => c.ligne === l)).map((code) => ({ kind: "ligne", code, name: `ligne ${code}` })),
    ...(station && !stationsOf(game.rides).has(station.code) ? [{ kind: "prise", code: station.code, name: `station ${station.nom}` }] : []),
  ];
  if (places.length) await write(username, "/api/visits", { places: places.map(({ kind, code }) => ({ kind, code })) }, "POST", gameChanged);
  return { around: !!station || lignes.length > 0, names: places.map((p) => p.name) };
}
