import { assert, assertEquals } from "@std/assert";
import { UPSERT_LINE } from "./collector.ts";
import { type Db, openDb } from "./db.ts";
import {
  buildRoads,
  currentLines,
  matchLines,
  matchPath,
  matchStats,
  refreshRoads,
  type RoadStore,
  type Way,
} from "./roadMatch.ts";

const DAY = 24 * 3600_000;
const NOW = Date.parse("2026-12-22T10:00:00Z");
// Repère en mètres autour de Belfort : x vers l'est, y vers le nord.
const at = (x: number, y: number) => ({
  lat: 47.62 + y / 111_195,
  lng: 6.86 + x / 74_950,
});
type XY = [number, number];
const way = (
  nodes: [number, ...XY][],
  tags: Record<string, string> = {},
): Way => ({
  nodes: nodes.map(([id]) => id),
  geometry: nodes.map(([, x, y]) => ({ lat: at(x, y).lat, lon: at(x, y).lng })),
  tags: { highway: "residential", ...tags },
});
const path = (...pts: XY[]) => pts.map(([x, y]) => at(x, y));

// Une rue vers l'est puis, au carrefour 2, une autre vers le nord.
const EAST = way([[1, 0, 0], [9, 150, 0.1], [2, 300, 0]]); // 9 : passage piéton, point inutile
const NORTH = way([[2, 300, 0], [3, 300, 300]]);
const SHAKY: XY[] = [[0, 3], [100, -4], [200, 4], [297, 3], [303, 150], [
  297,
  300,
]];

const matched = (ways: Way[], p: ReturnType<typeof path>) => {
  const r = matchPath(buildRoads(ways), p);
  assert("path" in r, "error" in r ? r.error : "");
  return r.path;
};
const failure = (ways: Way[], p: ReturnType<typeof path>) => {
  const r = matchPath(buildRoads(ways), p);
  assert("error" in r, "le tracé n'aurait pas dû être recalé");
  return r.error;
};
const near = (a: { lat: number; lng: number }, x: number, y: number) => {
  const b = at(x, y);
  const d = Math.hypot((a.lat - b.lat) * 111_195, (a.lng - b.lng) * 74_950);
  assert(d < 1, `à ${d.toFixed(1)} m du point attendu (${x}, ${y})`);
};

Deno.test("matchPath : un tracé qui tremble est ramené sur l'axe, sans point inutile", () => {
  const out = matched([EAST, NORTH], path(...SHAKY));
  assertEquals(out.length, 3); // départ, carrefour, arrivée
  near(out[0], 0, 0);
  near(out[1], 300, 0);
  near(out[2], 300, 300);
});

// Boulevard à deux chaussées séparées de 8 m, chacune à sens unique : 1 -> 2 au sud, 3 -> 4 au nord.
const DUAL = [
  way([[1, 0, 0], [2, 400, 0]], { oneway: "yes" }),
  way([[3, 400, 8], [4, 0, 8]], { oneway: "yes" }),
];

Deno.test("matchPath : choisit la chaussée du bon sens, même plus éloignée", () => {
  // Vers l'ouest mais tracé à 2 m de la chaussée sud : seule la chaussée nord (6 m) va dans ce sens.
  const out = matched(DUAL, path([400, 2], [0, 2]));
  near(out[0], 400, 8);
  near(out.at(-1)!, 0, 8);
});

Deno.test("matchPath : contresens suivi faute d'autre rue, un couloir de bus voisin est préféré", () => {
  const p = path([300, 0], [0, 0]);
  const oneway = way([[1, 0, 0], [2, 300, 0]], { oneway: "yes" });
  const alone = matched([oneway], p);
  near(alone[0], 300, 0);
  near(alone.at(-1)!, 0, 0);
  const lane = way([[3, 0, 9], [4, 300, 9]], {
    oneway: "yes",
    "oneway:bus": "no",
  });
  near(matched([oneway, lane], p).at(-1)!, 0, 9);
});

Deno.test("matchPath : demi-tour au milieu d'une rue, sans aller au bout ni déborder au départ", () => {
  const out = matched([EAST], path([0, 1], [200, 1], [200, -1], [0, -1]));
  const east = out.map((p) => (p.lng - at(0, 0).lng) * 74_950);
  assert(Math.abs(Math.max(...east) - 200) < 15, `va jusqu'à ${east}`);
  near(out[0], 0, 0);
  near(out.at(-1)!, 0, 0);
});

Deno.test("matchPath : rupture quand aucune rue ne suit le tracé", () => {
  const error = failure([EAST], path([0, 0], [300, 0], [300, 300]));
  assert(/^rupture près de 47\.62\d+, 6\.86\d+$/.test(error), error);
});

Deno.test("matchPath : refuse une longueur changée de plus de 2 %", () => {
  // Le tracé coupe un virage que la rue contourne : tout reste à moins de 25 m, mais la rue est plus longue.
  const zigzag = way([[1, 0, 0], [2, 40, 18], [3, 80, 0], [4, 120, 18], [
    5,
    160,
    0,
  ]]);
  const error = failure([zigzag], path([0, 0], [160, 0]));
  assert(/^longueur changée de 9\.\d %$/.test(error), error);
});

Deno.test("matchPath : refuse un écart de plus de 25 m", () => {
  // Une pointe de 30 m hors de toute rue, assez courte pour passer entre les points recalés et peser moins de 2 %.
  const long = way([[1, 0, 0], [2, 6000, 0]]);
  const spike = path([0, 0], [3003, 0], [3003, 30], [3003, 0], [6000, 0]);
  assertEquals(failure([long], spike), "écart de 27 m");
});

// Base en mémoire avec un tracé par ligne donnée.
const save = (
  db: Db,
  id: string,
  ligne: string,
  p: ReturnType<typeof path>,
  t = NOW,
) =>
  db.prepare(UPSERT_LINE).run(
    id,
    ligne,
    "FF0000",
    JSON.stringify(p),
    new Date(t).toISOString(),
  );
const ids = (db: Db, now = NOW) => currentLines(db, now).map((l) => l.shape_id);

Deno.test("matchLines : recale, garde le tracé d'Optymo en repli, et ne touche jamais à path", async () => {
  const db = openDb(":memory:");
  const good = path(...SHAKY), bad = path([0, 0], [300, 0], [600, 0]);
  save(db, "A", "1", good);
  save(db, "B", "2", bad);
  assertEquals(
    await matchLines(db, 1, () => Promise.resolve([EAST, NORTH]), NOW),
    2,
  );
  const [a, b] = currentLines(db, NOW);
  assertEquals(JSON.parse(a.display_path!).length, 3);
  assertEquals([a.path, b.path], [JSON.stringify(good), JSON.stringify(bad)]);
  assertEquals(b.display_path, null);
  const s = matchStats(db, NOW);
  assertEquals([s.total, s.matched, s.pending, s.at], [
    2,
    1,
    0,
    new Date(NOW).toISOString(),
  ]);
  assertEquals(s.fallbacks.map((f) => [f.shape_id, f.ligne]), [["B", "2"]]);
  assert(/^rupture/.test(s.fallbacks[0].reason));
});

Deno.test("matchLines : ne recalcule que si le tracé ou les rues ont changé", async () => {
  const db = openDb(":memory:");
  let reads = 0;
  const ways = () => (reads++, Promise.resolve([EAST, NORTH]));
  save(db, "A", "1", path(...SHAKY));
  save(db, "B", "2", path([0, 1], [300, 1]));
  assertEquals(await matchLines(db, 1, ways, NOW), 2);

  // Même réponse d'Optymo le lendemain : rien à faire, les rues ne sont même pas relues.
  save(db, "A", "1", path(...SHAKY), NOW + DAY);
  save(db, "B", "2", path([0, 1], [300, 1]), NOW + DAY);
  assertEquals(await matchLines(db, 1, ways, NOW + DAY), 0);
  assertEquals(reads, 1);

  // Tracé modifié : l'ancien recalage n'est plus affiché, et lui seul est refait.
  save(db, "B", "2", path([0, 1], [200, 1]), NOW + DAY);
  assertEquals(currentLines(db, NOW + DAY)[1].display_path, null);
  assertEquals(matchStats(db, NOW + DAY).pending, 1);
  assertEquals(await matchLines(db, 1, ways, NOW + DAY), 1);

  assertEquals(await matchLines(db, 2, ways, NOW + DAY), 2); // nouvelle copie des rues
});

Deno.test("currentLines : masque les tracés et les lignes retirés, sans les supprimer", () => {
  const db = openDb(":memory:");
  const p = path([0, 0], [300, 0]);
  save(db, "UP1", "1", p, NOW - DAY);
  save(db, "UP2", "2", p, NOW - DAY);
  assertEquals(ids(db), ["UP1", "UP2"]);
  save(db, "UN1", "1", p); // la ligne 1 change de tracé, la ligne 2 n'a pas répondu
  assertEquals(ids(db), ["UN1", "UP2"]);
  assertEquals(ids(db, NOW + 6.5 * DAY), ["UN1"]); // ligne 2 sans réponse depuis 7,5 jours
  assertEquals(
    db.prepare("SELECT COUNT(*) AS n FROM lines").get()!.n,
    3,
  );
});

// Copie des rues en mémoire ; `write` la date de `clock.now`.
function memoryStore(clock: { now: number }, text?: string, date?: number) {
  let file = text === undefined ? null : { text, date: date! };
  const store: RoadStore = {
    modified: () => Promise.resolve(file?.date ?? null),
    read: () => Promise.resolve(file!.text),
    write: (t) => {
      file = { text: t, date: clock.now };
      return Promise.resolve();
    },
    lastTry: -Infinity,
  };
  return store;
}
const OK = JSON.stringify({ elements: [EAST] });

Deno.test("refreshRoads : au plus un téléchargement par mois", async () => {
  const clock = { now: NOW };
  const store = memoryStore(clock);
  let calls = 0;
  const get = () => (calls++, Promise.resolve(OK));
  assertEquals(await refreshRoads(store, get, NOW), NOW);
  assertEquals(await refreshRoads(store, get, NOW + 29 * DAY), NOW);
  assertEquals(calls, 1);
  clock.now = NOW + 31 * DAY;
  assertEquals(await refreshRoads(store, get, clock.now), clock.now);
  assertEquals(calls, 2);
});

Deno.test("refreshRoads : Overpass en panne, l'ancienne copie reste et on réessaie le lendemain", async () => {
  const old = NOW - 40 * DAY;
  const store = memoryStore({ now: NOW }, OK, old);
  let calls = 0;
  const down = () => (calls++, Promise.reject(new Error("504")));
  assertEquals(await refreshRoads(store, down, NOW), old);
  assertEquals(await refreshRoads(store, down, NOW + 3600_000), old);
  assertEquals(calls, 1); // pas de nouvel essai le même jour
  // Réponse tronquée (dépassement de délai, statut 200) : refusée aussi.
  const partial = JSON.stringify({ elements: [EAST], remark: "timed out" });
  const half = () => (calls++, Promise.resolve(partial));
  assertEquals(await refreshRoads(store, half, NOW + DAY), old);
  assertEquals([calls, await store.read()], [2, OK]);
  // Sans aucune copie : null, la carte garde les tracés d'Optymo.
  assertEquals(await refreshRoads(memoryStore({ now: NOW }), down, NOW), null);
});
