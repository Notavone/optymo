import { haversineDistance } from "../shared/geoUtils.ts";
import { norm, type Poi } from "../shared/pois.ts";
import { download, onDisk, parseRoads, refreshRoads } from "./roadMatch.ts";

// Lieux nommés d'OpenStreetMap, pour la recherche de la carte (/api/pois). Même zone et même copie d'un mois que les rues.
const KEYS = [
  "shop",
  "amenity",
  "healthcare",
  "tourism",
  "leisure",
  "historic",
  "office",
  "railway",
];
const BOX = "(47.40,6.70,47.83,7.15)";
const QUERY = `[out:json][timeout:120];(nwr["name"][~"^(${
  KEYS.filter((k) => k !== "railway").join("|")
})$"~"."]${BOX};nwr["name"]["railway"~"^(station|halt)$"]${BOX};);out tags center qt;`;
// Déjà dans nos données (vélos), ou pas des destinations.
const IGNORED = new Set(
  "bicycle_rental parking parking_space parking_entrance bench waste_basket recycling waste_disposal vending_machine atm telephone post_box clock shelter hunting_stand grit_bin car_sharing fountain wayside_cross wayside_shrine boundary_stone vacant information"
    .split(" "),
);
const TYPES: Record<string, string> = {
  supermarket: "Supermarché",
  convenience: "Supérette",
  mall: "Centre commercial",
  chemist: "Parapharmacie",
  gas: "Station-service",
  tobacco: "Tabac",
  newsagent: "Presse",
  dry_cleaning: "Pressing",
  laundry: "Laverie",
  company: "Entreprise",
  insurance: "Assurance",
  estate_agent: "Agence immobilière",
  bus_station: "Gare routière",
  department_store: "Grand magasin",
  bakery: "Boulangerie",
  butcher: "Boucherie",
  hairdresser: "Coiffeur",
  clothes: "Vêtements",
  shoes: "Chaussures",
  books: "Librairie",
  florist: "Fleuriste",
  optician: "Opticien",
  beauty: "Institut de beauté",
  car: "Concessionnaire auto",
  car_repair: "Garage",
  doityourself: "Bricolage",
  furniture: "Meubles",
  sports: "Magasin de sport",
  electronics: "Électronique",
  travel_agency: "Agence de voyages",
  outpost: "Retrait de commandes",
  restaurant: "Restaurant",
  fast_food: "Restauration rapide",
  cafe: "Café",
  bar: "Bar",
  pub: "Bar",
  nightclub: "Discothèque",
  bank: "Banque",
  pharmacy: "Pharmacie",
  hospital: "Hôpital",
  clinic: "Clinique",
  doctors: "Médecin",
  doctor: "Médecin",
  dentist: "Dentiste",
  physiotherapist: "Kinésithérapeute",
  laboratory: "Laboratoire d'analyses",
  veterinary: "Vétérinaire",
  nursing_home: "Maison de retraite",
  school: "École",
  college: "Établissement d'enseignement",
  university: "Université",
  kindergarten: "Maternelle ou crèche",
  childcare: "Crèche",
  driving_school: "Auto-école",
  library: "Bibliothèque",
  cinema: "Cinéma",
  theatre: "Théâtre",
  arts_centre: "Centre culturel",
  community_centre: "Salle ou maison de quartier",
  place_of_worship: "Lieu de culte",
  townhall: "Mairie",
  post_office: "Poste",
  police: "Police ou gendarmerie",
  fire_station: "Pompiers",
  courthouse: "Tribunal",
  fuel: "Station-service",
  marketplace: "Marché",
  hotel: "Hôtel",
  museum: "Musée",
  attraction: "Site touristique",
  viewpoint: "Point de vue",
  park: "Parc",
  garden: "Jardin",
  playground: "Aire de jeux",
  sports_centre: "Centre sportif",
  fitness_centre: "Salle de sport",
  stadium: "Stade",
  pitch: "Terrain de sport",
  swimming_pool: "Piscine",
  castle: "Château",
  monument: "Monument",
  memorial: "Mémorial",
  government: "Administration",
  station: "Gare",
  halt: "Gare",
};
const DEFAULTS: Record<string, string> = {
  shop: "Commerce",
  healthcare: "Santé",
  tourism: "Site touristique",
  leisure: "Loisirs",
  historic: "Site historique",
  office: "Bureaux",
};

// À nom égal, ce qu'on cherche d'abord : le supermarché avant sa station-service, l'hôpital avant sa cafétéria.
const MAIN = new Set(
  "supermarket mall department_store hospital university station halt cinema townhall"
    .split(" "),
);
const NEAR_STOP_M = 1000;

type Element = {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags: Record<string, string>;
};

/**
 * Lieux d'une réponse Overpass, les plus utiles d'abord : près d'un arrêt Optymo, puis selon `MAIN`, puis les bâtiments et
 * terrains (magasin, campus) avant les simples points (guichet, comptoir).
 */
export function parsePois(
  text: string,
  stops: { lat: number; lng: number }[],
): Poi[] {
  const elements = parseRoads(text) as unknown as Element[];
  const isArea = (e: Element) => Number(e.type !== "node");
  const pois: (Poi & { ville?: string; rank: number })[] = [];
  const kept = new Map<string, Poi[]>();
  for (const e of elements.sort((a, b) => isArea(b) - isArea(a))) {
    const { tags } = e, at = e.center ?? e;
    const key = KEYS.find((k) => tags[k] && !IGNORED.has(tags[k]));
    if (!key || at.lat === undefined || at.lon === undefined) continue;
    const kind = tags[key].split(";")[0], { name } = tags;
    const poi = {
      id: e.type[0] + e.id,
      // Les gares ne portent que le nom de leur ville.
      nom: key !== "railway" || /gare/i.test(name)
        ? name
        : `Gare ${/^[aeiouyéèêâîôœ]/i.test(name) ? "d'" : "de "}${name}`,
      type: TYPES[kind] ?? DEFAULTS[key] ?? "Lieu",
      alias: [tags.short_name, tags.alt_name, tags.official_name]
        .filter(Boolean).join(" "),
      mots: tags.brand ?? "",
      lat: at.lat,
      lng: at.lon,
      ville: tags["addr:city"],
      rank: Number(!MAIN.has(kind)),
    };
    // Le même lieu est souvent dessiné deux fois : son terrain et son bâtiment, ou un point dedans.
    const same = `${norm(poi.nom)}|${poi.type}`, twins = kept.get(same) ?? [];
    if (twins.some((t) => distance(t, poi) < 200)) continue;
    if (!stops.some((s) => distance(s, poi) < NEAR_STOP_M)) poi.rank += 2;
    kept.set(same, [...twins, poi]);
    pois.push(poi);
  }
  // Peu de lieux portent leur commune : celle du plus proche qui l'a suffit pour chercher « leclerc belfort ».
  const towns = pois.filter((p) => p.ville);
  return pois.sort((a, b) => a.rank - b.rank).map(
    ({ ville, rank: _, ...p }) => {
      let best = 2000;
      if (!ville) {
        for (const t of towns) {
          const d = distance(t, p);
          if (d < best) [best, ville] = [d, t.ville];
        }
      }
      return { ...p, mots: [p.mots, ville].filter(Boolean).join(" ") };
    },
  );
}
type Point = { lat: number; lng: number };
const distance = (a: Point, b: Point) =>
  haversineDistance(a.lat, a.lng, b.lat, b.lng);

const poisOnDisk = onDisk("data/osm-pois.json");

/** Overpass, public et gratuit, est souvent plein : il demande de réessayer en doublant l'attente. */
async function downloadPois() {
  for (let wait = 60_000;; wait *= 2) {
    try {
      return await download(QUERY);
    } catch (e) {
      if (wait > 16 * 60_000) throw e;
    }
    await new Promise((done) => setTimeout(done, wait));
  }
}

let usedAt: number | null = null; // date de la copie déjà donnée
/** Donne à `use` la copie sur disque (réponse d'Overpass), puis la nouvelle si elle a été renouvelée. */
export async function loadPois(use: (text: string) => void) {
  const give = async (at: number | null) => {
    if (at === null || at === usedAt) return;
    use(await poisOnDisk.read());
    usedAt = at;
  };
  await give(await poisOnDisk.modified());
  await give(await refreshRoads(poisOnDisk, downloadPois, Date.now()));
}
