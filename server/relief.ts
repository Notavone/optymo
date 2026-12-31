// Altitudes de la zone des rues (IGN, RGE ALTI lue au pas de 25 m, Licence Ouverte), pour compter les montées des trajets à pied et à
// vélo. Une seule demande, gardée pour toujours : le relief ne change pas.

const FILE = "data/altitudes.bil"; // float32 petit-boutiste, du nord au sud puis d'ouest en est
const SOUTH = 47.40, WEST = 6.70, NORTH = 47.83, EAST = 7.15; // la zone de roadMatch.ts
const COLS = 1350, ROWS = 1912;
const URL_IGN = "https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0" +
  "&REQUEST=GetMap&LAYERS=ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES&STYLES=" +
  "&FORMAT=image/x-bil;bits=32&CRS=EPSG:4326" +
  `&BBOX=${SOUTH},${WEST},${NORTH},${EAST}&WIDTH=${COLS}&HEIGHT=${ROWS}`;
const RETRY_MS = 23 * 3600_000;

/** Altitude (m) d'un point, NaN si elle est inconnue. */
export type Relief = (lat: number, lng: number) => number;

/** Entre les centres des quatre cases voisines : la case la plus proche ferait des marches, donc de fausses montées. */
export function reliefOf(
  cells: Float32Array,
  cols = COLS,
  rows = ROWS,
): Relief {
  // Hors de France, une valeur absurde peut tenir lieu d'altitude.
  const known = cells.map((z) => z > 100 && z < 1500 ? z : NaN);
  return (lat, lng) => {
    const x = (lng - WEST) / (EAST - WEST) * cols - 0.5;
    const y = (NORTH - lat) / (NORTH - SOUTH) * rows - 0.5;
    const i = Math.floor(x), j = Math.floor(y);
    if (i < 0 || j < 0 || i + 1 >= cols || j + 1 >= rows) return NaN;
    const row = (k: number) =>
      known[k * cols + i] * (1 - x + i) + known[k * cols + i + 1] * (x - i);
    return row(j) * (1 - y + j) + row(j + 1) * (y - j);
  };
}

/** Date du fichier, null s'il manque. */
export const reliefDate = () =>
  Deno.stat(FILE).then((f) => f.mtime?.getTime() ?? 0, () => null);

/** null si le fichier manque ou est illisible : les trajets sont alors calculés à plat. */
export async function readRelief(): Promise<Relief | null> {
  if (await reliefDate() === null) return null;
  const { buffer } = await Deno.readFile(FILE);
  if (buffer.byteLength === 4 * COLS * ROWS) {
    return reliefOf(new Float32Array(buffer));
  }
  console.error("altitudes : fichier incomplet");
  return null;
}

let lastTry = -Infinity;
/** Télécharge les altitudes si elles manquent ; un échec se retente à la mise à jour du lendemain. */
export async function refreshRelief(now: number) {
  if (now - lastTry < RETRY_MS || await reliefDate() !== null) return;
  lastTry = now;
  try {
    const res = await fetch(URL_IGN, { signal: AbortSignal.timeout(60_000) });
    const data = new Uint8Array(await res.arrayBuffer());
    // Une page d'erreur peut arriver avec le statut 200.
    if (data.length !== 4 * COLS * ROWS) throw new Error(`HTTP ${res.status}`);
    await Deno.writeFile(`${FILE}.tmp`, data);
    await Deno.rename(`${FILE}.tmp`, FILE);
  } catch (e) {
    console.error("altitudes :", (e as Error).message);
  }
}
