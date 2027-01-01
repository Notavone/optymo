import type { FeedReads, Shape } from "./collector.ts";
import type { Db } from "./db.ts";
import { inDepot } from "./depots.ts";
import { projectOnPath } from "../shared/geoUtils.ts";
import { serviceDays, type Timetable } from "./timetable.ts";

// Données externes pour le modèle ML : météo (Open-Meteo, sans clé), jours fériés (calendrier.api.gouv.fr), vacances
// scolaires de l'académie de Besançon (data.education.gouv.fr), infos trafic Optymo (flux RSS) et perturbations
// détectées dans nos propres relevés (déviations, arrêts sautés, lignes sans bus).

const BELFORT = { lat: 47.64, lng: 6.86 };

export type Disruption = {
  kind: string;
  label: string;
  lignes: string[];
  shape: string | null;
  stop: string | null;
  from: number;
  to: number;
};
export type External = {
  weather: Map<number, [number, number, number]>; // heure epoch (ms / 3600000) -> pluie mm, neige cm, température °C
  holidays: Set<string>; // "2026-12-25"
  vacations: [number, number][]; // [début, fin[ en ms
  disruptions: Disruption[];
};
export const emptyExternal = (): External => ({
  weather: new Map(),
  holidays: new Set(),
  vacations: [],
  disruptions: [],
});

async function getJson(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

/** Numéro <n> de la dernière release des applications Android et iPhone (étiquette app-<n>), null si aucune. */
export async function latestApp() {
  const { tag_name } = await getJson(
    "https://api.github.com/repos/Notavone/optymo/releases/latest",
  );
  return Number(/^app-(\d+)$/.exec(tag_name)?.[1]) || null;
}

/** Météo horaire des 2 derniers jours et du jour (prévision), en base. */
export async function refreshWeather(db: Db) {
  const r = await getJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${BELFORT.lat}&longitude=${BELFORT.lng}` +
      "&hourly=precipitation,snowfall,temperature_2m&past_days=2&forecast_days=2&timezone=UTC",
  );
  const h = r.hourly as {
    time: string[];
    precipitation: number[];
    snowfall: number[];
    temperature_2m: number[];
  };
  const up = db.prepare(
    "INSERT OR REPLACE INTO weather (hour, precip, snow, temp) VALUES (?, ?, ?, ?)",
  );
  h.time.forEach((t, i) =>
    up.run(
      new Date(`${t}:00Z`).toISOString(),
      h.precipitation[i],
      h.snowfall[i],
      h.temperature_2m[i],
    )
  );
}

/** Jours fériés et vacances scolaires (zone A, académie de Besançon), en base. */
export async function refreshCalendar(db: Db) {
  const feries = await getJson(
    "https://calendrier.api.gouv.fr/jours-feries/metropole.json",
  ) as Record<string, string>;
  const upH = db.prepare(
    "INSERT OR REPLACE INTO holidays (day, label) VALUES (?, ?)",
  );
  for (const [day, label] of Object.entries(feries)) upH.run(day, label);
  const url = new URL(
    "https://data.education.gouv.fr/api/explore/v2.1/catalog/datasets/fr-en-calendrier-scolaire/records",
  );
  url.searchParams.set(
    "where",
    'search(location, "Besançon") and description like "Vacances"',
  );
  url.searchParams.set("limit", "100");
  url.searchParams.set("order_by", "end_date desc");
  const { results } = await getJson(url.toString()) as {
    results: { description: string; start_date: string; end_date: string }[];
  };
  const upV = db.prepare(
    "INSERT OR IGNORE INTO vacations (start, end, label) VALUES (?, ?, ?)",
  );
  for (const v of results) {
    upV.run(
      new Date(v.start_date).toISOString(),
      new Date(v.end_date).toISOString(),
      v.description,
    );
  }
}

/** Articles du flux RSS des infos trafic Optymo : titre, lien et lignes concernées. */
export function parseTrafficFeed(xml: string) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, item]) => {
    const tag = (t: string) =>
      item.match(new RegExp(`<${t}(?: [^>]*)?>([\\s\\S]*?)</${t}>`))?.[1]
        .trim() ?? "";
    const lignes =
      item.match(/Lignes\s*:\s*<strong>([\s\S]*?)<\/strong>/)?.[1] ?? "";
    return {
      ref: tag("guid").replace(/&#0?38;/g, "&") || tag("link"),
      label: tag("title").replace(/&#8211;/g, "–").replace(
        /&#0?39;|&#8217;/g,
        "'",
      ).replace(/&amp;/g, "&"),
      lignes: lignes.split(/[,\s]+/).filter(Boolean),
    };
  });
}

// Une perturbation reste active tant qu'elle est revue ; délai de grâce selon la fréquence de la source.
const GRACE_MS: Record<string, number> = {
  optymo: 25 * 60_000,
  detected: 10 * 60_000,
};

/** Ouvre une perturbation ou prolonge celle encore active de même source et référence. */
export function recordDisruption(
  db: Db,
  source: string,
  ref: string,
  d: {
    kind: string;
    label: string;
    lignes: string[];
    shape?: string;
    stop?: string;
  },
  now: number,
) {
  const at = new Date(now).toISOString();
  const open = db.prepare(
    "SELECT id FROM disruptions WHERE source = ? AND ref = ? AND last_seen > ? ORDER BY id DESC LIMIT 1",
  )
    .get(source, ref, new Date(now - GRACE_MS[source]).toISOString()) as {
      id: number;
    } | undefined;
  if (open) {
    db.prepare("UPDATE disruptions SET last_seen = ? WHERE id = ?").run(
      at,
      open.id,
    );
  } else {
    db.prepare(
      "INSERT INTO disruptions (source, ref, kind, label, lignes, shape_id, stop_code, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      source,
      ref,
      d.kind,
      d.label,
      d.lignes.join(","),
      d.shape ?? null,
      d.stop ?? null,
      at,
      at,
    );
  }
}

/** Courses théoriques en cours sur ces tracés, celles d'après minuit comprises. */
function runningTrips(tt: Timetable, shapes: Shape[], now: number) {
  const days = serviceDays(tt, now);
  return shapes.flatMap((s) => tt.trips.get(s.shape_id) ?? []).filter((t) =>
    days.some((d) =>
      d.services.has(t.service) && d.midnight + t.dep * 1000 <= now &&
      now <= d.midnight + t.end * 1000
    )
  );
}

const isSub = (s?: Shape) => s?.shape_id.startsWith("SN") ?? false;
const SILENT_MS = 20 * 60_000;

/**
 * État de chaque réseau. Sans aucun bus reçu depuis 20 min, l'horaire tranche : `arret` si aucune course n'est prévue (la nuit),
 * `panne` s'il y en a au moins 2 en cours, null avec une seule (son bus peut être muet) ou sans horaire. Une grève totale paraît
 * en panne.
 */
export function serviceState(
  shapesByLine: Map<string, Shape[]>,
  tt: Timetable | null,
  feedReads: Record<"urb" | "sub", FeedReads>,
  now: number,
) {
  const state = (reseau: "urb" | "sub") => {
    if (now - feedReads[reseau].last <= SILENT_MS) return "marche";
    if (!tt) return null;
    const n = runningTrips(
      tt,
      [...shapesByLine.values()].flat().filter((s) =>
        isSub(s) === (reseau === "sub")
      ),
      now,
    ).length;
    return n === 0 ? "arret" : n === 1 ? null : "panne";
  };
  return { urb: state("urb"), sub: state("sub") };
}

/**
 * Infos du flux à sa dernière lecture réussie, null avant. Pour les alertes (lineAlerts.ts) : une perturbation en base garde les
 * lignes de sa première lecture, et ne dit pas lesquelles sont dans le flux au même moment.
 */
export let trafficInfos: {
  at: number;
  items: ReturnType<typeof parseTrafficFeed>;
} | null = null;

export async function refreshTrafficInfos(db: Db) {
  const res = await fetch("https://www.optymo.fr/infos_trafic/feed", {
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`${res.status} infos trafic`);
  const items = parseTrafficFeed(await res.text());
  trafficInfos = { at: Date.now(), items };
  for (const it of items) {
    recordDisruption(db, "optymo", it.ref, { kind: "info", ...it }, Date.now());
  }
}

/**
 * Perturbations visibles dans nos relevés, à l'instant `now` :
 * - déviation : bus qui roule depuis 5 positions (2 min) à plus de 80 m de tous les tracés de sa ligne,
 *   sans être passé par un dépôt depuis 10 min : garé, son GPS allumé bouge assez pour qu'il semble rouler ;
 * - arrêt sauté : sur 90 min, au moins 3 bus passés aux arrêts qui l'encadrent sans passer par lui, et aucun par lui
 *   (arrêt déplacé, rue fermée) ;
 * - ligne sans bus : au moins 2 courses théoriques en cours (GTFS) et aucun bus de la ligne vu depuis 20 min (grève,
 *   interruption), pour une ligne vue dans la semaine, et seulement si son flux a été lu pendant ces 20 min
 *   (`feedReads`) : sinon, c'est notre collecte ou le site d'Optymo qui était en panne ;
 * - panne : aucun bus reçu d'un réseau en service (`serviceState`). Ne dit rien du trafic, donc le ML l'ignore.
 * Rend ce qui est vu à cet instant, avec ce que la base ne garde pas : les bus déviés ou passés sans l'arrêt, les courses sans
 * bus (lineAlerts.ts).
 */
export function detectDisruptions(
  db: Db,
  shapesByLine: Map<string, Shape[]>,
  timetable: Timetable | null,
  feedReads: Record<"urb" | "sub", FeedReads>,
  now: number,
) {
  const iso = (ms: number) => new Date(now - ms).toISOString();
  const found: {
    ref: string;
    kind: string;
    label: string;
    lignes: string[];
    shape?: string;
    stop?: string;
    buses?: string[];
    trips?: string[];
  }[] = [];

  const pos = db.prepare(
    "SELECT pupitre, ligne, course, lat, lng FROM positions INDEXED BY positions_fetched WHERE fetched_at > ? ORDER BY pupitre, horodate DESC",
  )
    .all(iso(10 * 60_000)) as {
      pupitre: string;
      ligne: string;
      course: string;
      lat: number;
      lng: number;
    }[];
  const byBus = Map.groupBy(pos, (p) => p.pupitre);
  for (const list of byBus.values()) {
    if (list.some(inDepot)) continue;
    const last = list.slice(0, 5);
    const shapes = shapesByLine.get(last[0].ligne) ?? [];
    if (
      last.length < 5 || !shapes.length ||
      last.some((p) => p.course !== last[0].course)
    ) continue;
    if (new Set(last.map((p) => `${p.lat},${p.lng}`)).size < 3) continue; // à l'arrêt ou position figée
    if (
      last.every((p) =>
        shapes.every((s) => projectOnPath(s.path, p).offset > 80)
      )
    ) {
      found.push({
        ref: `deviation|${last[0].ligne}`,
        kind: "deviation",
        label: `Bus ${last[0].pupitre} hors tracé`,
        lignes: [last[0].ligne],
        buses: [last[0].pupitre],
      });
    }
  }

  const arr = db.prepare(
    "SELECT pupitre, course, shape_id, stop_code, arrived_at FROM arrivals WHERE arrived_at > ? ORDER BY pupitre, arrived_at",
  )
    .all(iso(90 * 60_000)) as {
      pupitre: string;
      course: string;
      shape_id: string;
      stop_code: string;
      arrived_at: string;
    }[];
  const shapes = new Map(
    [...shapesByLine.values()].flat().map((s) => [s.shape_id, s]),
  );
  const skipped = new Map<string, string[]>(), served = new Set<string>();
  for (let k = 0; k < arr.length; k++) {
    const a = arr[k], b = arr[k + 1];
    served.add(`${a.shape_id}|${a.stop_code}`);
    if (
      !b || a.pupitre !== b.pupitre || a.course !== b.course ||
      a.shape_id !== b.shape_id
    ) continue;
    const stops = shapes.get(a.shape_id)?.stops ?? [];
    const i = stops.findIndex((s) => s.code === a.stop_code);
    if (i >= 0 && stops[i + 2]?.code === b.stop_code) {
      const key = `${a.shape_id}|${stops[i + 1].code}`;
      skipped.set(key, [...skipped.get(key) ?? [], a.pupitre]);
    }
  }
  for (const [key, buses] of skipped) {
    if (buses.length < 3 || served.has(key)) continue;
    const [shape, stop] = key.split("|");
    found.push({
      ref: `skip|${key}`,
      kind: "arret_saute",
      label: `Arrêt ${stop} non desservi`,
      lignes: [shapes.get(shape)!.ligne],
      shape,
      stop,
      buses,
    });
  }

  if (timetable) {
    const seen = new Set(
      (db.prepare("SELECT DISTINCT ligne FROM positions WHERE fetched_at > ?")
        .all(iso(20 * 60_000)) as { ligne: string }[]).map((r) => r.ligne),
    );
    const week = new Set(
      (db.prepare("SELECT DISTINCT ligne FROM positions WHERE fetched_at > ?")
        .all(iso(7 * 86_400_000)) as { ligne: string }[]).map((r) => r.ligne),
    );
    for (const [ligne, list] of shapesByLine) {
      if (seen.has(ligne) || !week.has(ligne)) continue;
      const read = feedReads[isSub(list[0]) ? "sub" : "urb"];
      if (read.since > now - 20 * 60_000 || read.last < now - 3 * 60_000) {
        continue;
      }
      const running = runningTrips(timetable, list, now);
      if (running.length >= 2) {
        found.push({
          ref: `noservice|${ligne}`,
          kind: "sans_bus",
          label: `Ligne ${ligne} : aucun bus en circulation`,
          lignes: [ligne],
          trips: running.map((t) => t.id),
        });
      }
    }
  }

  const service = serviceState(shapesByLine, timetable, feedReads, now);
  for (const reseau of ["urb", "sub"] as const) {
    if (service[reseau] !== "panne") continue;
    found.push({
      ref: `panne|${reseau}`,
      kind: "panne",
      label: `Position des bus ${
        reseau === "urb" ? "urbains" : "suburbains"
      } non reçue d'Optymo`,
      // Toutes les lignes du réseau : la base garde celles du début, et d'autres commencent pendant la panne.
      lignes: [...shapesByLine].filter(([, list]) =>
        list.length && isSub(list[0]) === (reseau === "sub")
      ).map(([ligne]) => ligne),
    });
  }

  for (const f of found) recordDisruption(db, "detected", f.ref, f, now);
  return found;
}

/** Données externes connues depuis `from` (ms), pour les variables du modèle ML. */
export function loadExternal(db: Db, from: number): External {
  const since = new Date(from - 86_400_000).toISOString();
  const weather = new Map(
    (db.prepare("SELECT hour, precip, snow, temp FROM weather WHERE hour >= ?")
      .all(since) as {
        hour: string;
        precip: number;
        snow: number;
        temp: number;
      }[])
      .map((
        r,
      ) => [
        Math.floor(Date.parse(r.hour) / 3600_000),
        [r.precip, r.snow, r.temp] as [number, number, number],
      ]),
  );
  const holidays = new Set(
    (db.prepare("SELECT day FROM holidays").all() as { day: string }[]).map((
      r,
    ) => r.day),
  );
  const vacations = (db.prepare("SELECT start, end FROM vacations").all() as {
    start: string;
    end: string;
  }[])
    .map((r) => [Date.parse(r.start), Date.parse(r.end)] as [number, number]);
  const disruptions = (db.prepare(
    "SELECT source, kind, label, lignes, shape_id, stop_code, first_seen, last_seen FROM disruptions WHERE last_seen >= ?",
  ).all(since) as {
    source: string;
    kind: string;
    label: string;
    lignes: string;
    shape_id: string | null;
    stop_code: string | null;
    first_seen: string;
    last_seen: string;
  }[])
    .map((r) => ({
      kind: r.kind,
      label: r.label,
      lignes: r.lignes ? r.lignes.split(",") : [],
      shape: r.shape_id,
      stop: r.stop_code,
      from: Date.parse(r.first_seen),
      to: Date.parse(r.last_seen) + GRACE_MS[r.source],
    }));
  return { weather, holidays, vacations, disruptions };
}
