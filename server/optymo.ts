import type { OptmymoItrFullObj, OptmymoLigneObj, Passage } from "../shared/types.ts";

const AJAX = "https://www.optymo.fr/wp-admin/admin-ajax.php";
const TZ = "Europe/Paris";

// ISO à la milliseconde, toujours au même format (comparable en texte dans SQLite).
export const iso = (i: Temporal.Instant) => new Date(i.epochMilliseconds).toISOString();

async function getOk(url: string) {
  // Une connexion muette arrêterait pour de bon la boucle de collecte qui l'attend.
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res;
}

/** Bus en circulation : réseau urbain (`urb`) ou suburbain (`sub`), deux flux distincts chez Optymo ; null si le flux est vide. */
export async function fetchBuses(reseau: "urb" | "sub" = "urb"): Promise<OptmymoItrFullObj | null> {
  return (await getOk(`${AJAX}?action=getItrBus&src=itrsub%2Fget_markers_${reseau}.php`)).json();
}

export async function fetchLine(n: string): Promise<OptmymoLigneObj[]> {
  return (await getOk(`${AJAX}?action=getLine&param=${encodeURIComponent(n)}`)).json();
}

export async function fetchPassagesHtml(code: string): Promise<string> {
  return (await getOk(`https://siv.optymo.fr/passage.php?ar=${encodeURIComponent(code)}&type=2`)).text();
}

/** "21/12/2026 10:41" (heure de Paris) -> ISO UTC */
export function horodateToIso(h: string): string {
  const [d, m, y, hh, mm] = h.split(/[\/ :]/).map(Number);
  return iso(Temporal.ZonedDateTime.from({ timeZone: TZ, year: y, month: m, day: d, hour: hh, minute: mm }).toInstant());
}

const decode = (s: string) =>
  s.replace(/<[^>]+>/g, "").replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"').trim();

/** Convertit "A l'approche" / "7 min" / "11:03" en instant ISO, relatif à fetchedAt. */
export function rawToEta(raw: string, fetchedAt: Temporal.Instant): string | null {
  if (/approche/i.test(raw)) return iso(fetchedAt);
  const min = raw.match(/^(\d+)\s*min/i);
  if (min) return iso(fetchedAt.add({ minutes: Number(min[1]) }));
  const hm = raw.match(/^(\d{1,2})[:h](\d{2})$/);
  if (hm) {
    const now = fetchedAt.toZonedDateTimeISO(TZ);
    let t = now.with({ hour: Number(hm[1]), minute: Number(hm[2]), second: 0, millisecond: 0, microsecond: 0, nanosecond: 0 });
    if (Temporal.ZonedDateTime.compare(t, now.subtract({ hours: 1 })) < 0) t = t.add({ days: 1 }); // passé minuit
    return iso(t.toInstant());
  }
  return null; // texte inconnu : gardé dans raw
}

export type BikeStation = { code: string; nom: string; lat: number; lng: number };

/** « RTTB » : publiée par Optymo, mais interdite au public. Ni affichée, ni proposée, ni relevée. */
export const PRIVATE_STATION = "st_d18njfsdlg9eg0lfroig";

export async function getBikeStations(): Promise<BikeStation[]> {
  return parseBikeStations(await (await getOk("https://www.optymo.fr/carte-en-temps-reel/")).text());
}

/** Stations e-VLS : variable JS `placesVLS` (chaîne JSON) de la page carte. Code = `id=` de `src` (st_…). */
export function parseBikeStations(html: string): BikeStation[] {
  const m = html.match(/placesVLS\s*=\s*("(?:[^"\\]|\\.)*")/);
  if (!m) throw new Error("placesVLS introuvable");
  const places = JSON.parse(JSON.parse(m[1])) as { nom: string; lat: string; lng: string; src: string }[];
  return places.map((p) => ({ code: new URL(p.src).searchParams.get("id")!, nom: p.nom, lat: Number(p.lat), lng: Number(p.lng) }))
    .filter((s) => s.code !== PRIVATE_STATION);
}

/** Relevé d'une station dans le flux officiel. `capacity` null : absente du flux. */
export type BikeReading = {
  code: string; updated_at: string; available: number; capacity: number | null;
  installed: boolean; renting: boolean; returning: boolean;
};
const GBFS_STALE_MS = 5 * 60_000; // le flux est renouvelé chaque minute

/** Flux officiel des vélos (GBFS 2.2, licence ODbL) : toutes les stations en deux requêtes. */
export async function fetchGbfs(): Promise<BikeReading[]> {
  const read = async (name: string) => (await getOk(`https://data.optymo.fr/vls/${name}.json`)).json();
  // Sans les capacités, les nombres restent utiles : la dernière capacité connue sert.
  const [status, info] = await Promise.all([read("station_status"), read("station_information").catch(() => null)]);
  return parseGbfs(status, info, Date.now());
}

type GbfsStatus = {
  station_id: string; num_bikes_available: number; last_reported: number;
  is_installed: boolean; is_renting: boolean; is_returning: boolean;
};
/** Lève une erreur si le flux est vide, figé ou illisible : les pages des stations prennent le relais. */
export function parseGbfs(status: unknown, info: unknown, now: number): BikeReading[] {
  const list = <T>(feed: unknown) => (feed as { data?: { stations?: T[] } } | null)?.data?.stations ?? [];
  const capacity = new Map(list<{ station_id: string; capacity?: number }>(info).map((s) => [s.station_id, s.capacity]));
  const out = list<GbfsStatus>(status)
    .filter((s) => s.station_id !== PRIVATE_STATION && Number.isInteger(s.num_bikes_available) && Number.isFinite(s.last_reported))
    .map((s) => ({
      code: s.station_id, updated_at: new Date(s.last_reported * 1000).toISOString(),
      available: s.num_bikes_available, capacity: capacity.get(s.station_id) ?? null,
      installed: s.is_installed !== false, renting: s.is_renting !== false, returning: s.is_returning !== false,
    }));
  if (!out.length) throw new Error("flux des vélos vide");
  if (out.every((s) => now - Date.parse(s.updated_at) > GBFS_STALE_MS)) throw new Error("flux des vélos figé");
  return out;
}

export async function fetchBikeStationHtml(code: string): Promise<string> {
  return (await getOk(`https://siv.optymo.fr/getinfo.php?id=${encodeURIComponent(code)}`)).text();
}

/** "Vélos disponibles : <b>12/20</b> … Mise à jour : 11:46:41" (heure de Paris, jour de fetchedAt). */
export function parseBikeStation(html: string, fetchedAt: Temporal.Instant) {
  const m = decode(html).match(/disponibles\s*:\s*(\d+)\s*\/\s*(\d+)[\s\S]*?jour\s*:\s*(\d{1,2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const now = fetchedAt.toZonedDateTimeISO(TZ);
  let t = now.with({ hour: Number(m[3]), minute: Number(m[4]), second: Number(m[5]), millisecond: 0, microsecond: 0, nanosecond: 0 });
  if (Temporal.ZonedDateTime.compare(t, now.add({ hours: 1 })) > 0) t = t.subtract({ days: 1 }); // relevé d'avant minuit
  return { available: Number(m[1]), capacity: Number(m[2]), updated_at: iso(t.toInstant()) };
}

export function parsePassages(html: string, fetchedAt: Temporal.Instant): Passage[] {
  const re = /<span class="cartouche[^"]*">([\s\S]*?)<\/span>[\s\S]*?<div class="f2">([\s\S]*?)<\/div>[\s\S]*?<div class="f3">([\s\S]*?)<\/div>/g;
  return [...html.matchAll(re)].map((m, rank) => {
    const raw = decode(m[3]);
    return { rank, ligne: decode(m[1]), destination: decode(m[2]), raw, eta_at: rawToEta(raw, fetchedAt) };
  });
}
