import {
  type Bet,
  type Championships,
  changeCost,
  CUT,
  DUEL,
  type Duel,
  frameId,
  FRAMES,
  type Game,
  indexed,
  type Kind,
  KINDS,
  type Period,
  REPORT_POINTS,
  REPORTS_PER_DAY,
  SHOP,
  WORN,
  type WornKind,
} from "../shared/game.ts";
import { type Ride, RIDE_KINDS, type RideTotal } from "../shared/rides.ts";
import { type Db, transaction } from "./db.ts";
import {
  busyLines,
  type LineDay,
  type PunctualityRow,
  ranking,
  totalBy,
  USUAL_DAYS,
} from "./punctuality.ts";
import { weightOf } from "./reports.ts";

// Le jeu : points gagnés par les signalements confirmés, championnats des lignes et duels à l'arrêt (shared/game.ts). Le solde
// n'est pas enregistré : il se recalcule depuis `reports`, `bets`, `duels` et `spent`, et ne peut donc pas s'en écarter.

const TZ = "Europe/Paris", MIN = 60_000, DAY = 24 * 60 * MIN;
const isoAt = (t: number) => new Date(t).toISOString();
const paris = (t: number) =>
  Temporal.Instant.fromEpochMilliseconds(t).toZonedDateTimeISO(TZ);
/** Jour de Paris, « 2026-12-31 ». */
export const parisDay = (t: number) => paris(t).toPlainDate().toString();
const at = (day: Temporal.PlainDate, hour: number) =>
  day.toZonedDateTime({ timeZone: TZ, plainTime: { hour } }).epochMilliseconds;

/**
 * Saison en cours, un trimestre : le solde repart de zéro à chacune. `from` : son début, comparable aux dates enregistrées. La
 * première commence avec le jeu, pour garder les points d'avant le 1er janvier 2027.
 */
export function seasonAt(now: number) {
  const d = paris(now).toPlainDate();
  const first = d.with({ month: d.month - (d.month - 1) % 3, day: 1 });
  const start = first.toString() <= "2027-01-01" ? "" : first.toString();
  return {
    start,
    from: start && isoAt(at(first, 0)),
    end: first.add({ months: 3 }).subtract({ days: 1 }).toString(),
  };
}

/** Points du compte dans la saison : une mise compte à son paiement, un gain de championnat à son règlement. Jour UTC pour la limite des signalements : aucun bus ne roule quand il change. */
export function pointsOf(db: Db, userId: number, now: number): number {
  const { n, staked, won, duels, spent } = db.prepare(`
    SELECT (SELECT SUM(MIN(n, ${REPORTS_PER_DAY})) FROM (
        SELECT COUNT(*) AS n FROM reports WHERE user_id = :id AND verdict = 1 AND present = 1 AND at >= :from GROUP BY substr(at, 1, 10))) AS n,
      (SELECT SUM(stake) FROM bets WHERE user_id = :id AND COALESCE(at, start) >= :from) AS staked,
      (SELECT SUM(won) FROM bets WHERE user_id = :id AND COALESCE(won_at, start) >= :from) AS won,
      (SELECT SUM(COALESCE(won, 0) - stake) FROM duels WHERE user_id = :id AND at >= :from) AS duels,
      (SELECT SUM(price) FROM spent WHERE user_id = :id AND at >= :from) AS spent`)
    .get({ id: userId, from: seasonAt(now).from }) as Record<
      "n" | "staked" | "won" | "duels" | "spent",
      number | null
    >;
  return REPORT_POINTS * (n ?? 0) - (staked ?? 0) + (won ?? 0) + (duels ?? 0) -
    (spent ?? 0);
}

// --- Indice des prix : le solde médian des comptes actifs, pour que les prix suivent les soldes. Les gains n'y sont pas liés,
// sinon ils feraient monter les soldes, donc l'indice, sans fin. Montants estimés, faute de soldes réels.

const INDEX_POINTS = 500; // solde médian où l'indice commence à dépasser 1
const ACTIVE_DAYS = 14;
const MIN_ACTIVE = 5; // en dessous, l'indice, public, dirait le solde de quelqu'un

/** Enregistre l'indice du jour, une seule fois. */
export function saveIndex(db: Db, now: number) {
  const day = parisDay(now);
  if (db.prepare("SELECT 1 FROM price_index WHERE day = ?").get(day)) return;
  const users = db.prepare(`
    SELECT DISTINCT user_id AS id FROM reports
    WHERE user_id IS NOT NULL AND verdict = 1 AND present = 1 AND at >= ?`)
    .all(isoAt(now - ACTIVE_DAYS * DAY)) as { id: number }[];
  const points = users.map((u) => pointsOf(db, u.id, now))
    .sort((a, b) => a - b);
  const mid = points.length >> 1;
  const median = points.length % 2
    ? points[mid]
    : (points[mid - 1] + points[mid]) / 2;
  const value = points.length < MIN_ACTIVE
    ? 1
    : Math.max(1, Math.round(4 * median / INDEX_POINTS) / 4);
  db.prepare("INSERT INTO price_index VALUES (?, ?)").run(day, value);
}

/** Indice du jour `day`, ou du dernier connu avant lui dans la saison ; 1 au début de chacune, quand les soldes sont à zéro. */
export function indexAt(db: Db, day: string, now: number) {
  const row = db.prepare(
    "SELECT value FROM price_index WHERE day <= ? AND day >= ? ORDER BY day DESC LIMIT 1",
  ).get(day, seasonAt(now).start) as { value: number } | undefined;
  return row?.value ?? 1;
}

/** Verdict du GPS sur un signalement, null s'il n'est pas encore connu, et les points qu'il rapporte à `userId`, son auteur. */
export function reportResult(db: Db, id: number, userId: number | null) {
  const r = db.prepare(
    "SELECT verdict, present, user_id, at FROM reports WHERE id = ?",
  ).get(id) as
    | {
      verdict: number | null;
      present: number;
      user_id: number | null;
      at: string;
    }
    | undefined;
  if (!r) return null;
  let points = 0;
  if (r.verdict && r.present && userId !== null && r.user_id === userId) {
    const { n } = db.prepare(`
      SELECT COUNT(*) AS n FROM reports
      WHERE user_id = ? AND verdict = 1 AND present = 1 AND substr(at, 1, 10) = ? AND id <= ?`)
      .get(userId, r.at.slice(0, 10), id) as { n: number };
    if (n <= REPORTS_PER_DAY) points = REPORT_POINTS;
  }
  return { verdict: r.verdict, points };
}

const duelsToday = (db: Db, userId: number, now: number) =>
  (db.prepare("SELECT COUNT(*) AS n FROM duels WHERE user_id = ? AND at >= ?")
    .get(userId, isoAt(at(paris(now).toPlainDate(), 0))) as { n: number }).n;

/** Ce que la page Compte montre du jeu : privé, comme le reste du compte. */
export function gameOf(db: Db, userId: number, now: number): Game {
  const r = db.prepare(`
    SELECT (SELECT username FROM users WHERE id = :id) AS username, (SELECT trusted FROM users WHERE id = :id) AS trusted,
      COALESCE(SUM(verdict), 0) AS confirmed, COUNT(verdict) AS checked,
      COALESCE(SUM(verdict = 1 AND present = 1 AND substr(at, 1, 10) = :day), 0) AS today
    FROM reports WHERE user_id = :id`)
    .get({ id: userId, day: isoAt(now).slice(0, 10) }) as
      & Record<"trusted" | "confirmed" | "checked" | "today", number>
      & { username: string };
  const duels = duelsToday(db, userId, now);
  return {
    username: r.username,
    points: pointsOf(db, userId, now),
    weight: weightOf(db, userId),
    trusted: !!r.trusted,
    confirmed: r.confirmed,
    checked: r.checked,
    paidToday: Math.min(r.today, REPORTS_PER_DAY),
    // Par championnat : les paris du jour cacheraient celui du mois.
    bets: db.prepare(`
      SELECT kind, start, ligne, stake, won FROM (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY kind ORDER BY start DESC) AS rank FROM bets WHERE user_id = ?)
      WHERE rank <= 3 OR won IS NULL ORDER BY won IS NOT NULL, start DESC`)
      .all(userId) as Bet[],
    duels: db.prepare(
      "SELECT id, at, ligne, stake, guess_at, model_at, optymo_at, passed_at, won FROM duels WHERE user_id = ? ORDER BY id DESC LIMIT 5",
    ).all(userId) as Duel[],
    duelsLeft: Math.max(0, DUEL.perDay - duels),
    extraDuelsLeft: Math.min(
      DUEL.extra,
      Math.max(0, DUEL.perDay + DUEL.extra - duels),
    ),
    index: indexAt(db, parisDay(now), now),
    seasonEnd: seasonAt(now).end,
    owned: ownedBy(db, userId),
    worn: wornBy(db, userId),
    caught: db.prepare(`
      SELECT ligne, SUM(n) AS n FROM (
        SELECT ligne, COUNT(*) AS n FROM reports WHERE user_id = :id AND verdict = 1 AND present = 1 GROUP BY ligne
        UNION ALL SELECT ligne, 0 FROM caught_lines WHERE user_id = :id
        UNION ALL SELECT code, 0 FROM rides WHERE user_id = :id AND kind = 'ligne'
      ) GROUP BY ligne`).all({ id: userId }) as Game["caught"],
    rides: db.prepare(
      "SELECT kind, code, n, seconds, meters FROM rides WHERE user_id = ?",
    ).all(userId) as RideTotal[],
  };
}

const UUID_RE = /^[0-9a-f-]{36}$/, LINE_RE = /^\w{1,4}$/;
/** Ligne ou station possible. Pas la table `lines` : l'horaire propose aussi des lignes dont Optymo ne publie aucun tracé. */
const known = (db: Db, kind: unknown, code: unknown) =>
  RIDE_KINDS.includes(kind as Ride["kind"]) && typeof code === "string" &&
  (kind === "ligne"
    ? LINE_RE.test(code)
    : !!db.prepare("SELECT 1 FROM bike_stations WHERE code = ?").get(code));
const MAX_SECONDS = 4 * 3600, MAX_METERS = 100_000;
/**
 * Ajoute aux totaux du compte les voyages de trajets suivis (`Rode[]`, non vérifié), que l'appareil a confirmés avec sa position : le
 * serveur le croit, ces totaux privés ne rapportent aucun point. Un trajet déjà reçu (réseau coupé avant la réponse, deux onglets)
 * ne compte pas deux fois.
 */
export function addRides(db: Db, userId: number, trips: unknown) {
  if (!Array.isArray(trips)) return;
  const once = db.prepare(
    "INSERT OR IGNORE INTO ride_ids (user_id, id) VALUES (?, ?)",
  );
  const add = db.prepare(`
    INSERT INTO rides (user_id, kind, code, n, seconds, meters) VALUES (?, ?, ?, 1, ?, ?)
    ON CONFLICT DO UPDATE SET n = n + 1, seconds = seconds + excluded.seconds, meters = meters + excluded.meters`);
  const upTo = (x: unknown, max: number) =>
    Number.isInteger(x) && Number(x) > 0 && Number(x) <= max;
  transaction(db, () => {
    for (const t of trips.slice(0, 20)) {
      const { id, rides } = (t ?? {}) as { id?: unknown; rides?: unknown };
      if (typeof id !== "string" || !UUID_RE.test(id)) continue;
      if (!Array.isArray(rides) || !once.run(userId, id).changes) continue;
      for (const r of rides.slice(0, 10)) {
        const { kind, code, seconds, meters } = (r ?? {}) as Ride;
        if (
          !known(db, kind, code) ||
          !upTo(seconds, MAX_SECONDS) || !upTo(meters, MAX_METERS)
        ) continue;
        add.run(userId, kind, code, seconds, meters);
      }
    }
  });
}

/**
 * Lignes et stations trouvées sur place (`{ kind, code }[]`, non vérifié) : 0 voyage dans les totaux, sans date. L'appareil a
 * comparé sa position lui-même, le serveur le croit comme pour `addRides`.
 */
export function addVisits(db: Db, userId: number, places: unknown) {
  if (!Array.isArray(places)) return;
  const add = db.prepare(
    "INSERT OR IGNORE INTO rides (user_id, kind, code, n, seconds, meters) VALUES (?, ?, ?, 0, 0, 0)",
  );
  for (const p of places.slice(0, 20)) {
    const { kind, code } = (p ?? {}) as Ride;
    if (known(db, kind, code)) add.run(userId, kind, code);
  }
}

/** Lignes d'un trajet suivi, envoyées par le site d'avant `addRides` (non vérifié). Leur numéro seul, sans date ni trajet. */
export function catchLines(db: Db, userId: number, lignes: unknown) {
  if (!Array.isArray(lignes)) return;
  const add = db.prepare(
    "INSERT OR IGNORE INTO caught_lines (user_id, ligne) SELECT DISTINCT ?, ligne FROM lines WHERE ligne = ?",
  );
  for (const l of lignes.slice(0, 10)) {
    if (typeof l === "string") add.run(userId, l);
  }
}

// --- Boutique

const ownedBy = (db: Db, userId: number) =>
  db.prepare("SELECT item FROM spent WHERE user_id = ? AND item LIKE '%:%'")
    .all(userId).map((r) => r.item as string);
/** Ce que porte le compte : la forme de ses bus et son titre. */
export const wornBy = (db: Db, userId: number): Game["worn"] =>
  Object.fromEntries(
    db.prepare("SELECT kind, item FROM worn WHERE user_id = ?").all(userId)
      .map((r) => [r.kind, r.item]),
  );
const spend = (
  db: Db,
  userId: number,
  item: string,
  price: number,
  now: number,
) =>
  db.prepare("INSERT INTO spent (user_id, at, item, price) VALUES (?, ?, ?, ?)")
    .run(userId, isoAt(now), item, price);

/** Prix de base d'un article, ou la raison qui empêche ce compte de l'acheter. */
function priceOf(db: Db, userId: number, id: string, now: number) {
  const owned = ownedBy(db, userId);
  if (owned.includes(id)) return "déjà acheté";
  const item = SHOP.find((i) => i.id === id);
  if (item) return item.price;
  const [, ligne, name] = id.split(":");
  const rank = FRAMES.findIndex((f) => frameId(ligne, f.id) === id);
  if (rank < 0 || name === undefined) return "article inconnu";
  if (!gameOf(db, userId, now).caught.some((c) => c.ligne === ligne)) {
    return "ligne non trouvée";
  }
  if (rank > 0 && !owned.includes(frameId(ligne, FRAMES[rank - 1].id))) {
    return "cadre précédent manquant";
  }
  return FRAMES[rank].price;
}

/** Achète un article, porté aussitôt s'il se porte. `price` : celui que la page montrait. Rend la raison du refus, ou null. */
export function buy(db: Db, userId: number, body: unknown, now: number) {
  const { item, price } = (body ?? {}) as Record<string, unknown>;
  if (typeof item !== "string" || typeof price !== "number") {
    return "article inconnu";
  }
  const base = priceOf(db, userId, item, now);
  if (typeof base === "string") return base;
  const due = indexed(base, indexAt(db, parisDay(now), now));
  if (price < due) return "prix changé";
  if (pointsOf(db, userId, now) < due) return "pas assez de points";
  spend(db, userId, item, due, now);
  wear(db, userId, { kind: item.split(":")[0], item });
  return null;
}

/** Porte un article acheté ; `item` null : plus aucun de cette sorte. Rend la raison du refus, ou null. */
export function wear(db: Db, userId: number, body: unknown) {
  const { kind, item } = (body ?? {}) as Record<string, unknown>;
  if (!WORN.includes(kind as WornKind)) return "article inconnu";
  if (item === null) {
    db.prepare("DELETE FROM worn WHERE user_id = ? AND kind = ?")
      .run(userId, kind as WornKind);
    return null;
  }
  if (
    typeof item !== "string" || !item.startsWith(`${kind}:`) ||
    !ownedBy(db, userId).includes(item)
  ) return "article non acheté";
  db.prepare(
    "INSERT OR REPLACE INTO worn (user_id, kind, item) VALUES (?, ?, ?)",
  )
    .run(userId, kind as WornKind, item);
  return null;
}

// --- Championnats

const BASE: Record<Kind, number> = { jour: 20, semaine: 50, mois: 100 };
const CHANGE: Record<Kind, number> = { jour: 5, semaine: 15, mois: 25 }; // frais d'un changement de ligne
// Prix multiplié par 4 à la fermeture, aux deux tiers de la période. Sur 9 journées de décembre 2026, choisir le premier du
// classement provisoire donnait le vainqueur 3 fois à 10 h, 4 à midi, 5 à 14 h et 6 à 16 h, contre une chance sur 5 au départ :
// l'avantage du retardataire (x 3,3 à 16 h) reste sous la hausse du prix. À mesurer aussi sur des semaines et des mois.
const LATE = 4, CLOSE = 2 / 3, STEP = 5;
const FIRST_HOUR = 6, LAST_HOUR = 21; // service urbain

const days = (p: { start: Temporal.PlainDate; end: Temporal.PlainDate }) => ({
  start: p.start.toString(),
  end: p.end.toString(),
});
/** La période de `kind` qui contient le jour `d`. */
function periodAt(kind: Kind, d: Temporal.PlainDate) {
  if (kind === "jour") return { start: d, end: d };
  if (kind === "mois") {
    return { start: d.with({ day: 1 }), end: d.with({ day: d.daysInMonth }) };
  }
  const start = d.subtract({ days: d.dayOfWeek - 1 });
  return { start, end: start.add({ days: 6 }) };
}

/**
 * Où l'on s'inscrit à l'instant `now`, et à quel prix : la période en cours, ou la suivante une fois fermées. `indexOn` : l'indice
 * des prix d'un jour. Celui de l'ouverture des inscriptions vaut jusqu'à leur fermeture : s'il suivait les soldes, attendre
 * pourrait coûter moins cher.
 */
export function entryOf(
  kind: Kind,
  now: number,
  indexOn: (day: string) => number = () => 1,
) {
  const span = (p: ReturnType<typeof periodAt>) => {
    const opens = at(p.start, FIRST_HOUR);
    return { opens, closes: opens + CLOSE * (at(p.end, LAST_HOUR) - opens) };
  };
  let p = periodAt(kind, paris(now).toPlainDate());
  if (now >= span(p).closes) p = periodAt(kind, p.end.add({ days: 1 }));
  const { opens, closes } = span(p);
  const before = periodAt(kind, p.start.subtract({ days: 1 }));
  const index = indexOn(parisDay(span(before).closes));
  const base = BASE[kind] * index;
  const part = Math.max(0, (now - opens) / (closes - opens));
  const steps = Math.round(base * (1 + (LATE - 1) * part) / STEP);
  // Le prix change quand le prix exact dépasse la moitié du palier.
  const rises = opens +
    ((steps + 0.5) * STEP / base - 1) / (LATE - 1) * (closes - opens);
  return {
    ...days(p),
    price: steps * STEP,
    rises: rises < closes ? isoAt(rises) : null,
    closes: isoAt(closes),
    fee: indexed(CHANGE[kind], index),
  };
}
/** `entryOf` à l'indice enregistré. */
export const entryFor = (db: Db, kind: Kind, now: number) =>
  entryOf(kind, now, (day) => indexAt(db, day, now));

/** Garde la ponctualité des jours finis (avant `today`) : `counts` n'en remonte que 30, un mois et son habitude en demandent 61. */
export function saveDays(db: Db, rows: PunctualityRow[], today: string) {
  const add = db.prepare(
    "INSERT OR IGNORE INTO line_days (day, ligne, early, ok, late) VALUES (?, ?, ?, ?, ?)",
  );
  transaction(db, () => {
    for (const [day, group] of Map.groupBy(rows, (r) => r.day)) {
      if (day >= today) continue;
      for (const r of totalBy(group, "ligne", ["early", "ok", "late"])) {
        add.run(day, r.key, r.early, r.ok, r.late);
      }
    }
  });
}
export const savedDays = (db: Db) =>
  db.prepare("SELECT day, ligne, early, ok, late FROM line_days")
    .all() as LineDay[];

/** Ce qui reste des périodes jouées : personne n'avait la bonne ligne, ou le partage ne tombait pas juste. Sans la commission. */
const carryOf = (db: Db, kind: Kind) =>
  (db.prepare(
    "SELECT COALESCE(SUM(stake - won - fee), 0) AS n FROM bets WHERE kind = ? AND won IS NOT NULL",
  ).get(kind) as { n: number }).n;

/**
 * Règle les périodes finies avant `today`. La cagnotte, moins la commission, va, à parts égales, à ceux qui ont choisi la première ligne ; sinon elle
 * passe à la période suivante. Une ligne non classée est remboursée. Le dernier jour d'une période doit être enregistré
 * (`saveDays`) ; au bout de 48 h, il ne le sera plus (panne, jour sans bus) et elle se règle sans lui.
 */
export function settleBets(db: Db, today: string) {
  const open = db.prepare(
    "SELECT DISTINCT kind, start FROM bets WHERE won IS NULL ORDER BY start",
  ).all() as { kind: Kind; start: string }[];
  if (!open.length) return;
  const saved = savedDays(db), known = new Set(saved.map((r) => r.day));
  const waiting = new Set<Kind>(); // une période attend : les suivantes aussi, pour le report de cagnotte
  for (const { kind, start } of open) {
    const { end } = periodAt(kind, Temporal.PlainDate.from(start));
    const last = end.toString();
    if (
      last >= today || waiting.has(kind) ||
      !known.has(last) && today <= end.add({ days: 2 }).toString()
    ) {
      waiting.add(kind);
      continue;
    }
    const lines = ranking(saved, start, last).map((r) => r.ligne);
    transaction(db, () => {
      const bets = db.prepare(
        "SELECT rowid AS id, user_id, ligne, stake FROM bets WHERE kind = ? AND start = ?",
      ).all(kind, start) as {
        id: number;
        user_id: number | null;
        ligne: string;
        stake: number;
      }[];
      const played = bets.filter((b) => lines.includes(b.ligne));
      // Compte supprimé : sa mise reste dans la cagnotte, sans plus rien gagner.
      const winners = played.filter((b) =>
        b.ligne === lines[0] && b.user_id !== null
      );
      const cut = (b: typeof bets[number]) => Math.floor(b.stake / CUT);
      const pot = carryOf(db, kind) +
        played.reduce((s, b) => s + b.stake - cut(b), 0);
      const share = Math.floor(pot / (winners.length || 1));
      const set = db.prepare(
        "UPDATE bets SET won = ?, fee = ?, won_at = ? WHERE rowid = ?",
      );
      for (const b of bets) {
        set.run(
          !played.includes(b) ? b.stake : winners.includes(b) ? share : 0,
          played.includes(b) ? cut(b) : 0,
          today,
          b.id,
        );
      }
    });
  }
}

/** Les trois championnats. `rows` : jours finis et jour en cours. */
export function championships(
  db: Db,
  rows: LineDay[],
  now: number,
): Championships {
  const today = paris(now).toPlainDate();
  const since = (n: number) => today.subtract({ days: n }).toString();
  const stakes = (kind: Kind, { start }: Period) =>
    db.prepare(
      `SELECT COALESCE(SUM(stake - stake / ${CUT}), 0) AS pot, COUNT(*) AS players FROM bets WHERE kind = ? AND start = ?`,
    ).get(kind, start) as { pot: number; players: number };
  return {
    all: KINDS.map((kind) => {
      const p = periodAt(kind, today), current = days(p);
      const last = days(periodAt(kind, p.start.subtract({ days: 1 })));
      const running = stakes(kind, current), entry = entryFor(db, kind, now);
      running.pot += carryOf(db, kind);
      return {
        kind,
        current: {
          ...current,
          rows: ranking(rows, current.start, current.end),
          ...running,
        },
        // Période suivante : ses mises seules, le reste de celle en cours n'est pas encore connu.
        entry: {
          ...entry,
          ...(entry.start === current.start ? running : stakes(kind, entry)),
        },
        last: { ...last, rows: ranking(rows, last.start, last.end) },
      };
    }),
    // Sans aujourd'hui : la journée commence, ses passages feraient tomber sous le seuil une ligne qui le dépasse de peu.
    lines: [...busyLines(rows, since(7), since(1)).keys()].sort(),
    usual: Object.fromEntries(
      totalBy(
        rows.filter((r) => r.day >= since(USUAL_DAYS)),
        "ligne",
        ["early", "ok", "late"],
      ).map((r) => [r.key, r.ok / (r.early + r.ok + r.late)]),
    ),
  };
}

/**
 * Inscrit le compte, choix définitif. `price` et `start` : ce que la page montrait ; refusé si le prix a monté ou si la période a
 * changé, pour ne jamais prendre plus que ce qui a été lu. Rend la raison du refus, ou null.
 */
export function placeBet(
  db: Db,
  userId: number,
  body: unknown,
  lines: string[],
  now: number,
): string | null {
  const { kind, ligne, price, start } = (body ?? {}) as Record<string, unknown>;
  if (!KINDS.includes(kind as Kind) || typeof price !== "number") {
    return "championnat inconnu";
  }
  if (typeof ligne !== "string" || !lines.includes(ligne)) {
    return "ligne non classée";
  }
  const entry = entryFor(db, kind as Kind, now);
  if (start !== entry.start || price < entry.price) return "prix changé";
  if (pointsOf(db, userId, now) < entry.price) return "pas assez de points";
  const { changes } = db.prepare(
    "INSERT OR IGNORE INTO bets (user_id, kind, start, ligne, stake, at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(userId, kind as Kind, entry.start, ligne, entry.price, isoAt(now));
  return changes ? null : "déjà inscrit";
}

/** Change la ligne d'une inscription tant qu'elles sont ouvertes. `price` : le coût montré, détruit ; la mise ne change pas. */
export function changeBet(
  db: Db,
  userId: number,
  body: unknown,
  lines: string[],
  now: number,
): string | null {
  const { kind, ligne, price, start } = (body ?? {}) as Record<string, unknown>;
  if (!KINDS.includes(kind as Kind) || typeof price !== "number") {
    return "championnat inconnu";
  }
  if (typeof ligne !== "string" || !lines.includes(ligne)) {
    return "ligne non classée";
  }
  const entry = entryFor(db, kind as Kind, now);
  const bet = db.prepare(
    "SELECT rowid AS id, ligne, stake FROM bets WHERE user_id = ? AND kind = ? AND start = ? AND won IS NULL",
  ).get(userId, kind as Kind, entry.start) as
    | { id: number; ligne: string; stake: number }
    | undefined;
  if (start !== entry.start || !bet) return "pas inscrit";
  if (bet.ligne === ligne) return "même ligne";
  const cost = changeCost(entry.price, bet.stake, entry.fee);
  if (price < cost) return "prix changé";
  if (pointsOf(db, userId, now) < cost) return "pas assez de points";
  transaction(db, () => {
    spend(db, userId, "ligne", cost, now);
    db.prepare("UPDATE bets SET ligne = ? WHERE rowid = ?").run(ligne, bet.id);
  });
  return null;
}

// --- Duels

const LOST_MS = 30 * MIN; // après la dernière des trois heures, le bus ne sera plus vu à l'arrêt

/** Points rendus par un duel : le gain si `guess` est plus près du passage que les deux autres, la mise s'il n'en bat qu'un. */
export function duelWon(
  passed: number,
  guess: number,
  model: number,
  optymo: number,
) {
  const gap = (t: number) => Math.abs(passed - t);
  const beaten = [model, optymo].filter((t) => gap(guess) < gap(t)).length;
  return [0, DUEL.stake, DUEL.gain][beaten];
}

/**
 * Ouvre un duel sur le bus `bus` à l'arrêt `stop_code`. `ours` et `optymo` : les deux prévisions, calculées par le serveur. Les trois
 * heures sont à la minute, comme à l'écran. `shown` : mise montrée, frais compris. Rend son `id`, ou la raison du refus. Gain mesuré sur les 26 au 30/12/2026 : de dix
 * façons de jouer sans réfléchir (la nôtre + 1 min, celle d'Optymo - 1 min…), aucune ne rapporte sous 32 points.
 */
export function openDuel(
  db: Db,
  userId: number,
  bus: { pupitre: string; ligne: string; course: string; stop_code: string },
  minutes: unknown,
  ours: number,
  optymo: number,
  now: number,
  shown: unknown = DUEL.stake, // absente : version précédente du site
): number | string {
  const wait = (eta: number) => Math.max(0, Math.round((eta - now) / MIN));
  const w = wait(ours);
  const m = Number.isInteger(minutes) ? Number(minutes) : -1;
  if (m < 0 || m > 60) {
    return "minutes invalides";
  }
  if (w < DUEL.min || w > DUEL.max) return "bus trop proche ou trop loin";
  if (
    db.prepare("SELECT 1 FROM duels WHERE user_id = ? AND won IS NULL")
      .get(userId)
  ) return "duel en cours";
  // Un signalement déplace le bus jusqu'au relevé suivant : faux, il rendrait notre prévision facile à battre.
  if (
    db.prepare("SELECT 1 FROM reports WHERE at > ? AND pupitre = ?")
      .get(isoAt(now - 2 * MIN), bus.pupitre)
  ) return "bus signalé à l'instant";
  const today = duelsToday(db, userId, now);
  if (today >= DUEL.perDay + DUEL.extra) return "limite du jour";
  const stake = DUEL.stake + (today >= DUEL.perDay ? DUEL.fee : 0);
  if (typeof shown !== "number" || shown < stake) return "prix changé";
  if (pointsOf(db, userId, now) < stake) return "pas assez de points";
  const when = (n: number) => isoAt(now + n * MIN);
  return Number(
    db.prepare(`
    INSERT INTO duels (user_id, at, stake, pupitre, ligne, course, stop_code, guess_at, model_at, optymo_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      userId,
      isoAt(now),
      stake,
      bus.pupitre,
      bus.ligne,
      bus.course,
      bus.stop_code,
      when(m),
      when(w),
      when(wait(optymo)),
    ).lastInsertRowid,
  );
}

/** Son auteur seul lit un duel : null pour les autres. */
export const duelOf = (db: Db, id: number, userId: number) =>
  (db.prepare(
    "SELECT won, passed_at, guess_at, model_at, optymo_at, ligne, stake FROM duels WHERE id = ? AND user_id = ?",
  ).get(id, userId) ?? null) as Omit<Duel, "id" | "at"> | null;

/**
 * Règle les duels dont le bus est passé, vu par le GPS. Un passage venu d'un signalement (`addArrival`) ne compte pas : son auteur
 * fixerait lui-même le résultat ; la mise est alors rendue, comme pour un bus jamais vu à l'arrêt. Un jour après, il ne reste que le
 * jour, la mise et le gain : le bus et l'arrêt diraient où était l'usager.
 */
export function settleDuels(db: Db, now: number) {
  const pass = db.prepare(`
    SELECT arrived_at AS at, EXISTS (
      SELECT 1 FROM reports r WHERE r.at = a.arrived_at AND r.pupitre = a.pupitre AND r.stop_code = a.stop_code) AS reported
    FROM arrivals a WHERE stop_code = ? AND ligne = ? AND arrived_at > ? AND pupitre = ? AND course = ?
    ORDER BY arrived_at LIMIT 1`);
  const close = db.prepare(
    "UPDATE duels SET won = ?, passed_at = ? WHERE id = ?",
  );
  const open = db.prepare("SELECT * FROM duels WHERE won IS NULL")
    .all() as (Duel & { pupitre: string; course: string; stop_code: string })[];
  for (const d of open) {
    const p = pass.get(d.stop_code, d.ligne, d.at, d.pupitre, d.course) as
      | { at: string; reported: number }
      | undefined;
    const [guess, model, optymo] = [d.guess_at, d.model_at, d.optymo_at]
      .map((x) => Date.parse(x));
    if (p && !p.reported) {
      close.run(
        duelWon(Date.parse(p.at), guess, model, optymo),
        p.at,
        d.id,
      );
    } else if (p || now > Math.max(guess, model, optymo) + LOST_MS) {
      close.run(d.stake, null, d.id);
    }
  }
  db.prepare(`
    UPDATE duels SET at = substr(at, 1, 10), pupitre = '', ligne = '', course = '', stop_code = '', guess_at = '', model_at = '',
      optymo_at = '', passed_at = NULL
    WHERE won IS NOT NULL AND pupitre <> '' AND at < ?`).run(isoAt(now - DAY));
}
