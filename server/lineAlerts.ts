import type { Shape } from "./collector.ts";
import type { Db } from "./db.ts";
import { type detectDisruptions, trafficInfos } from "./external.ts";
import { notify } from "./notifications.ts";

// Alertes de perturbation envoyées aux comptes, pour leurs lignes favorites : chaque info trafic d'Optymo, et nos propres
// détections (`detectDisruptions`) une fois confirmées. La table `disruptions`, lue par le ML et les trajets, ne change pas.

const MIN = 60_000, HOUR = 60 * MIN;
const CLOSE_MS = HOUR; // deux bus déviés à moins d'une heure d'écart se confirment
const REJOIN_MS = 30 * MIN; // au-delà, le bus est rentré au dépôt, il n'a pas fait un détour
const LASTS_MS = 20 * MIN; // en plus des 20 min sans bus de `detectDisruptions`
const FLICKER_MS = 10 * MIN;
const MISSED_TRIPS = 4; // un boîtier GPS muet cache une course : deux bus muets ne font pas une ligne arrêtée
// Silence après lequel une perturbation revue est nouvelle. Arrêts : une rue fermée se revoit mal un dimanche ou un jour férié,
// d'où un long week-end. Lignes sans bus et textes republiés : une nuit.
const LONG_MS = 4 * 24 * HOUR, SHORT_MS = 12 * HOUR;
const ROUND_MS = 3 * MIN; // d'un tour au suivant (2 min), avec de la marge
const FIRST_START_MS = 2 * HOUR; // les 90 min d'historique d'un arrêt sauté, avec de la marge
const OPTYMO_MS = 25 * MIN; // comme GRACE_MS (external.ts) : au-delà, le flux n'est plus lu et on ne sait plus
const NIGHT_END = 6, NIGHT_START = 22; // heure de Paris

/** Perturbation confirmée, telle qu'affichée. */
export type LineAlert = {
  lignes: string[];
  title: string;
  body: string;
  /** Info d'Optymo sur son site ; null pour une détection à nous. */
  link: string | null;
};
type Found = ReturnType<typeof detectDisruptions>;
/** `keys` : ce qui la reconnaît d'une fois sur l'autre, par ligne ; `known` : cette ligne a déjà été alertée du même épisode. */
type Alert = LineAlert & {
  parts: { ligne: string; keys: string[]; known: (now: number) => boolean }[];
};

const iso = (t: number) => new Date(t).toISOString();
const byNumber = (a: string, b: string) => Number(a) - Number(b);
const paris = (t: number) =>
  Temporal.Instant.fromEpochMilliseconds(t).toZonedDateTimeISO("Europe/Paris");

/**
 * Rend la fonction à appeler après chaque `detectDisruptions`, avec ce qu'elle a trouvé : elle envoie les nouvelles alertes et
 * rend toutes les perturbations confirmées en cours. Confirmées :
 * - déviation : en une heure, au moins 2 bus de la ligne ont quitté le tracé puis l'ont rejoint plus loin, dans la même course,
 *   en sautant au moins un même arrêt, qu'aucun bus de la ligne n'a desservi depuis. Un bus qui sort du dépôt ou y rentre ne
 *   rejoint rien : c'étaient presque tous les cas ;
 * - arrêt sauté : règle de `detectDisruptions` (3 passages), par au moins 2 bus différents ;
 * - ligne sans bus : 20 min de plus et au moins 4 courses manquées, comptées tant que le reste du réseau roule (`emptyLines`).
 * shortcut: bus déviés et courses manquées gardés en mémoire, un redémarrage retarde une confirmation en cours ; les mettre en
 * base si le serveur redémarre souvent en journée.
 */
export function createLineAlerts(db: Db, shapesByLine: Map<string, Shape[]>) {
  // Une entrée par sortie de tracé ; `t` : dernier tour où le bus y est vu.
  let seen: { ligne: string; bus: string; t: number }[] = [];
  const empty = new Map<
    string,
    { from: number; last: number; trips: Set<string> }
  >();

  const stopName = db.prepare("SELECT nom FROM stops WHERE code = ?");
  const nameOf = (code: string) =>
    (stopName.get(code) as { nom: string } | undefined)?.nom ?? code;
  // INDEXED BY : sans lui, SQLite relit tous les passages du bus depuis le début.
  const passes = db.prepare(`
    SELECT course, shape_id, stop_code, arrived_at FROM arrivals INDEXED BY arrivals_at
    WHERE pupitre = ? AND ligne = ? AND arrived_at BETWEEN ? AND ? ORDER BY arrived_at`);

  const served = db.prepare(
    "SELECT 1 FROM arrivals WHERE ligne = ? AND stop_code = ? AND arrived_at > ? LIMIT 1",
  );

  /** Arrêts sautés par un bus vu hors tracé à `t` ; null s'il ne venait pas du tracé ou ne l'a pas rejoint. */
  function detour({ ligne, bus, t }: typeof seen[number]) {
    const rows = passes.all(
      bus,
      ligne,
      iso(t - REJOIN_MS),
      iso(t + REJOIN_MS),
    ) as {
      course: string;
      shape_id: string;
      stop_code: string;
      arrived_at: string;
    }[];
    const k = rows.findIndex((r) => r.arrived_at > iso(t));
    const before = rows[k - 1], after = rows[k];
    if (!before || !after || before.course !== after.course) return null;
    if (
      Date.parse(after.arrived_at) - Date.parse(before.arrived_at) > REJOIN_MS
    ) return null;
    const shape = shapesByLine.get(ligne)?.find((s) =>
      s.shape_id === before.shape_id
    );
    const codes = shape?.stops.map((s) => s.code) ?? [];
    const i = codes.indexOf(before.stop_code);
    const j = codes.indexOf(after.stop_code, i + 1);
    return i >= 0 && j > i + 1
      ? {
        ligne,
        bus,
        t,
        shape: shape!,
        codes,
        skipped: codes.slice(i + 1, j),
      }
      : null;
  }

  function deviations(found: Found, now: number): Alert[] {
    for (const { kind, buses, lignes: [ligne] } of found) {
      if (kind !== "deviation") continue;
      const [bus] = buses!;
      // Vu aussi au tour précédent : la même sortie. Après un tour sur le tracé, une autre.
      const last = seen.findLast((s) => s.bus === bus && s.ligne === ligne);
      if (last && now - last.t <= ROUND_MS) last.t = now;
      else seen.push({ ligne, bus, t: now });
    }
    seen = seen.filter((s) => s.t > now - CLOSE_MS);
    const detours = seen.flatMap((s) => detour(s) ?? []);
    const alerts: Alert[] = [];
    for (const a of detours) {
      const common = detours.flatMap((b) =>
        b.ligne === a.ligne && b.bus !== a.bus
          ? [a.skipped.filter((c) =>
            b.skipped.includes(c) &&
            !served.get(a.ligne, c, iso(Math.min(a.t, b.t)))
          )]
          : []
      ).find((stops) => stops.length);
      if (!common) continue;
      const keys = common.map((c) => `arret|${a.ligne}|${c}`);
      if (alerts.some((x) => x.parts[0].keys.some((k) => keys.includes(k)))) {
        continue;
      }
      const from = nameOf(a.codes[a.codes.indexOf(common[0]) - 1]);
      const to = nameOf(a.codes[a.codes.lastIndexOf(common.at(-1)!) + 1]);
      alerts.push({
        parts: [part(a.ligne, keys, LONG_MS)],
        lignes: [a.ligne],
        title: `déviation entre ${from} et ${to}`,
        body: `D'après les positions des bus, ceux vers ${
          a.shape.ends[1]
        } font un détour et ne desservent pas les arrêts entre ${from} et ${to}.`,
        link: null,
      });
    }
    return alerts;
  }

  function skippedStops(found: Found): Alert[] {
    return found.flatMap(({ stop, shape, buses, lignes }) => {
      if (!stop || new Set(buses).size < 2) return [];
      const [ligne] = lignes;
      const end = shapesByLine.get(ligne)?.find((s) => s.shape_id === shape)
        ?.ends[1];
      return [{
        parts: [part(ligne, [`arret|${ligne}|${stop}`], LONG_MS)],
        lignes,
        title: `arrêt ${nameOf(stop)} non desservi`,
        body:
          `D'après les positions des bus, ceux vers ${end} ne passent plus par l'arrêt ${
            nameOf(stop)
          }.`,
        link: null,
      }];
    });
  }

  // « U… » ou « S… » : urbain et suburbain ont chacun leur flux.
  const network = (ligne: string) =>
    shapesByLine.get(ligne)?.[0]?.shape_id[0] ?? "";
  const running = db.prepare(
    "SELECT DISTINCT ligne FROM positions INDEXED BY positions_fetched WHERE fetched_at > ?",
  );
  /**
   * Le compte ne court que si au moins autant de lignes du réseau roulent qu'il en manque, et repart de zéro sinon : flux figé,
   * ou qui revient peu à peu.
   */
  function emptyLines(found: Found, now: number): Alert[] {
    const missing = found.filter((f) => f.trips);
    if (missing.length === 0) return [];
    const seenLines = (running.all(iso(now - FLICKER_MS)) as {
      ligne: string;
    }[]).map((r) => r.ligne);
    for (const { trips, lignes: [ligne] } of missing) {
      const same = (l: string) => network(l) === network(ligne);
      if (
        seenLines.filter(same).length <
          missing.filter((f) => same(f.lignes[0])).length
      ) {
        empty.delete(ligne);
        continue;
      }
      let e = empty.get(ligne);
      if (!e || now - e.last > FLICKER_MS) {
        empty.set(ligne, e = { from: now, last: now, trips: new Set() });
      }
      e.last = now;
      for (const id of trips!) e.trips.add(id);
    }
    return [...empty].flatMap(([ligne, e]) => {
      if (
        e.last !== now || now - e.from < LASTS_MS ||
        e.trips.size < MISSED_TRIPS
      ) return [];
      return [{
        parts: [part(ligne, [`sans_bus|${ligne}`], SHORT_MS)],
        lignes: [ligne],
        title: "aucun bus en circulation",
        body:
          "D'après les positions des bus, aucun ne circule depuis plus de 30 min, alors que l'horaire en prévoit.",
        link: null,
      }];
    });
  }

  function optymo(infos: typeof trafficInfos, now: number): Alert[] {
    if (!infos || now - infos.at > OPTYMO_MS) return [];
    const items = infos.items.filter((i) => i.lignes.length > 0);
    return items.map(({ ref, label, lignes }) => ({
      parts: lignes.map((ligne) => {
        const byRef = `optymo|${ref}|${ligne}`;
        const byText = `texte|${ligne}|${label}`;
        // Les titres sont généraux (« Travaux… ») : le même sous un autre numéro n'est une republication que si l'ancien numéro
        // a quitté le flux. Ensemble, ce sont deux infos.
        const other = items.some((i) =>
          i.ref !== ref && i.label === label && i.lignes.includes(ligne)
        );
        return {
          ligne,
          keys: [byRef, byText],
          known: () =>
            seenAt(byRef) !== "" ||
            (!other && seenAt(byText) > iso(now - SHORT_MS)),
        };
      }),
      lignes: [...lignes].sort(byNumber),
      title: "info trafic d'Optymo",
      body: label,
      link: ref.startsWith("https://www.optymo.fr/") ? ref : null,
    }));
  }

  const get = db.prepare("SELECT seen_at FROM line_alerts WHERE key = ?");
  const seenAt = (key: string) =>
    (get.get(key) as { seen_at: string } | undefined)?.seen_at ?? "";
  const mark = db.prepare(`
    INSERT INTO line_alerts (key, seen_at) VALUES (?, ?)
    ON CONFLICT (key) DO UPDATE SET seen_at = excluded.seen_at`);
  /** Même épisode si l'une des clés a été vue depuis moins de `silence`. */
  const part = (ligne: string, keys: string[], silence: number) => ({
    ligne,
    keys,
    known: (now: number) => keys.some((k) => seenAt(k) > iso(now - silence)),
  });
  const riders = db.prepare(`
    SELECT user_id, code FROM favorites
    WHERE kind = 'lines' AND code IN (SELECT value FROM json_each(?))`);

  function send(a: Alert, parts: Alert["parts"], now: number) {
    const rows = riders.all(JSON.stringify(parts.map((p) => p.ligne))) as {
      user_id: number;
      code: string;
    }[];
    const tonight = paris(now).withPlainTime({ hour: NIGHT_START })
      .epochMilliseconds;
    for (const [user, favs] of Map.groupBy(rows, (r) => r.user_id)) {
      const lignes = favs.map((f) => f.code).sort(byNumber);
      const name = lignes.length > 1
        ? `Lignes ${lignes.slice(0, -1).join(", ")} et ${lignes.at(-1)}`
        : `Ligne ${lignes[0]}`;
      notify(db, { user }, {
        key: `perturbation|${parts[0].keys[0]}|${iso(now)}`,
        title: `${name} : ${a.title}`,
        body: a.body,
        url: "#/compte/lignes",
        tag: `perturbation|${parts[0].keys[0]}`,
        // Un téléphone rallumé la nuit ne doit pas sonner non plus.
        expiresAt: Math.min(tonight, now + (a.link ? 12 : 1) * HOUR),
        urgency: "normal",
      }, now);
    }
  }

  return (
    found: Found,
    now: number,
    infos = trafficInfos,
  ): LineAlert[] => {
    // Clé vide : premier démarrage. Ce qui est vu juste après avait déjà commencé.
    if (!seenAt("")) mark.run("", iso(now));
    const starting = seenAt("") > iso(now - FIRST_START_MS);
    const { hour } = paris(now);
    const night = hour < NIGHT_END || hour >= NIGHT_START;
    const active = [
      ...optymo(infos, now),
      ...deviations(found, now),
      ...skippedStops(found),
      ...emptyLines(found, now),
    ];
    for (const a of active) {
      const fresh = a.parts.filter((p) => !p.known(now));
      for (const p of a.parts) {
        // Nouvelle la nuit : pas retenue, donc encore nouvelle à 6 h si elle dure.
        if (night && !starting && fresh.includes(p)) continue;
        for (const k of p.keys) mark.run(k, iso(now));
      }
      if (fresh.length && !night && !starting) send(a, fresh, now);
    }
    return active.map(({ parts: _, ...a }) => a);
  };
}
