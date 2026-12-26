import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { seeded } from "./ml.ts";
import { gap, project, toXY, type Way } from "./roadMatch.ts";
import {
  type Anchor,
  anchor,
  buildStreets,
  distances,
  type Mode,
  route,
  type Streets,
  verified,
} from "./streets.ts";

// Repère en mètres autour de Belfort : x vers l'est, y vers le nord.
type XY = [number, number];
const at = (x: number, y: number) => ({
  lat: 47.62 + y / 111_195,
  lng: 6.86 + x / 74_950,
});
const way = (nodes: [number, ...XY][], tags: Record<string, string> = {}) => ({
  nodes: nodes.map(([id]) => id),
  geometry: nodes.map(([, x, y]) => ({ lat: at(x, y).lat, lon: at(x, y).lng })),
  tags: { highway: "residential", ...tags },
});
const place = (s: Streets, mode: Mode, [x, y]: XY) => {
  const a = anchor(s, mode, at(x, y));
  assert(a, `aucune rue près de (${x}, ${y})`);
  return a;
};
/** Mètres de `from` à `to`, arrondis ; `backwards` : de `to` à `from`. */
const meters = (
  s: Streets,
  mode: Mode,
  from: XY,
  to: XY,
  backwards = false,
  maxM = 5000,
) => {
  const [d] = distances(
    s,
    mode,
    place(s, mode, from),
    [place(s, mode, to)],
    maxM,
    backwards,
  );
  return d === null ? null : Math.round(d);
};

// Pâté de maisons de 300 m sur 100 m. Seule la rue du sud (1 → 2) change d'un test à l'autre.
const block = (south: Record<string, string>) =>
  buildStreets([
    way([[1, 0, 0], [2, 300, 0]], south),
    way([[2, 300, 0], [3, 300, 100], [4, 0, 100], [1, 0, 0]]),
  ]);
const WEST: XY = [100, 0], EAST: XY = [200, 0]; // tous deux sur la rue du sud
const DIRECT = 100, AROUND = 700;

Deno.test("sens unique : respecté à vélo dans les deux sens et à rebours, ignoré à pied", () => {
  const s = block({ oneway: "yes" });
  assertEquals(meters(s, "bike", WEST, EAST), DIRECT);
  assertEquals(meters(s, "bike", EAST, WEST), AROUND);
  assertEquals(meters(s, "bike", WEST, EAST, true), AROUND);
  assertEquals(meters(s, "bike", EAST, WEST, true), DIRECT);
  assertEquals(meters(s, "foot", EAST, WEST), DIRECT);
  // Le long du pâté, d'une rue à l'autre : le sens unique impose le détour au retour.
  assertEquals(meters(s, "bike", [100, 100], EAST), 400);
  assertEquals(meters(s, "bike", EAST, [100, 100]), 400);
  assertEquals(meters(s, "bike", [0, 50], EAST), 250);
  assertEquals(meters(s, "bike", EAST, [0, 50]), 550);
});

Deno.test("fauteuil : ni escaliers ni voie dite non accessible, le reste comme à pied", () => {
  for (const [tag, value] of [["highway", "steps"], ["wheelchair", "no"]]) {
    const s = block({ [tag]: value });
    assertEquals(meters(s, "foot", [0, 0], [300, 0]), 300);
    assertEquals(meters(s, "wheel", [0, 0], [300, 0]), 500);
  }
  for (const wheelchair of ["yes", "limited"]) {
    assertEquals(meters(block({ wheelchair }), "wheel", WEST, EAST), DIRECT);
  }
});

Deno.test("fauteuil : lieu sur un escalier ou un îlot, le bout de chemin jusqu'à la rue n'est pas vérifié", () => {
  const s = buildStreets([
    way([[1, 0, 0], [2, 300, 0], [3, 300, 100], [4, 0, 100], [1, 0, 0]]),
    way([[2, 300, 0], [5, 340, 0]], { highway: "steps" }),
    way([[5, 340, 0], [6, 380, 0]], { highway: "footway" }), // au bout de l'escalier, sans autre accès
    way([[4, 0, 100], [7, 0, 140]], { highway: "footway", wheelchair: "no" }),
    way([[8, 150, 40], [9, 150, 60]], { highway: "steps" }), // relié à rien, même à pied
    way([[10, 50, 3], [11, 90, 3]], { highway: "footway" }), // trottoir que la carte ne relie pas à la rue
    way([[12, 50, 20], [13, 90, 20]], { highway: "footway" }), // îlot loin de la rue
  ]);
  const sur = (p: XY) => verified(s, at(...p));
  assertEquals(sur([100, 5]), true);
  assertEquals(sur([100, -60]), true); // en retrait de la rue, sans rien de plus proche
  assertEquals(sur([300, 0]), true); // au pied de l'escalier
  assertEquals(sur([320, 2]), false); // sur l'escalier
  assertEquals(sur([360, 2]), false); // sur l'îlot
  assertEquals(sur([2, 130]), false); // voie dite non accessible
  assertEquals(sur([150, 50]), false);
  assertEquals(sur([70, 4]), true);
  assertEquals(sur([70, 20]), false);
  assertEquals(sur([100, -400]), false); // aucune rue à moins de 300 m
  // L'allée la plus proche compte, même si le trajet part de la rue d'à côté : coupée du réseau, puis reliée.
  const allee = (nodes: [number, ...XY][]) =>
    buildStreets([
      way([[1, 0, 0], [2, 300, 0], [5, 600, 0]]),
      way(nodes, { highway: "service", service: "driveway" }),
    ]);
  const coupee = allee([[3, 100, 55], [4, 200, 55]]);
  assertEquals(anchor(coupee, "wheel", at(150, 35))?.seg, 0);
  assertEquals(verified(coupee, at(150, 35)), false);
  const reliee = allee([[2, 300, 0], [3, 200, 55], [4, 100, 55]]);
  assertEquals(anchor(reliee, "wheel", at(150, 35))?.seg, 0);
  assertEquals(verified(reliee, at(150, 35)), true);
});

Deno.test("sens unique : contresens cyclables, sens inversé et ronds-points", () => {
  const cases: [Record<string, string>, number, number][] = [ // vers l'est, vers l'ouest
    [{ "oneway:bicycle": "no" }, DIRECT, DIRECT],
    [{ cycleway: "opposite" }, DIRECT, DIRECT],
    [{ "cycleway:left": "opposite_lane" }, DIRECT, DIRECT],
    [{ "cycleway:left:oneway": "no" }, DIRECT, DIRECT],
    [
      { "cycleway:left:oneway": "no", "oneway:bicycle": "yes" },
      DIRECT,
      AROUND,
    ],
    [{ cycleway: "lane" }, DIRECT, AROUND],
    [{ oneway: "-1" }, AROUND, DIRECT],
  ];
  for (const [tags, east, west] of cases) {
    const s = block({ oneway: "yes", ...tags });
    const found = [
      meters(s, "bike", WEST, EAST),
      meters(s, "bike", EAST, WEST),
    ];
    assertEquals(found, [east, west], JSON.stringify(tags));
  }
  const s = block({ junction: "roundabout" });
  assertEquals(meters(s, "bike", EAST, WEST), AROUND);
});

Deno.test("sens unique : un point au droit du carrefour part et arrive par toutes ses rues", () => {
  // Au sud-est du carrefour 2, les deux rues sont à la même distance : le choix de l'une ne doit imposer aucun détour.
  const s = block({ oneway: "yes" });
  const corner: XY = [303, -4], north: XY = [300, 50];
  assertEquals(meters(s, "bike", corner, north), 55);
  assertEquals(meters(s, "bike", north, corner), 55);
  assertEquals(meters(s, "bike", EAST, corner), 105);
});

Deno.test("lieu placé sur une vraie rue plutôt que sur une allée, si elle n'est pas beaucoup plus loin", () => {
  const s = buildStreets([
    way([[1, 0, 0], [2, 300, 0]]),
    way([[1, 0, 0], [3, 0, 100]]),
    way([[3, 0, 100], [4, 300, 100]], {
      highway: "service",
      service: "driveway",
    }),
  ]);
  const y = (north: number) =>
    Math.round(anchor(s, "foot", at(150, north))!.q[1] - toXY(47.62, 6.86)[1]);
  assertEquals([y(30), y(60), y(64), y(66), y(100)], [0, 0, 0, 100, 100]);
});

Deno.test("droits de passage selon le mode", () => {
  const cases: [Record<string, string>, boolean, boolean][] = [ // à pied, à vélo
    [{ highway: "steps" }, true, false],
    [{ highway: "footway" }, true, false],
    [{ highway: "footway", bicycle: "yes" }, true, true],
    [{ highway: "pedestrian" }, true, true],
    [{ highway: "cycleway" }, true, true],
    [{ highway: "path", bicycle: "no" }, true, false],
    [{ highway: "track" }, true, true],
    [{ bicycle: "use_sidepath" }, true, false],
    [{ foot: "no" }, false, true],
    [{ access: "private" }, false, false],
    [{ access: "private", foot: "yes" }, true, false],
    [{ access: "no", bicycle: "designated" }, false, true],
    [{ access: "no", bus: "yes" }, true, false],
    [{ highway: "busway", access: "no", psv: "yes" }, true, false],
    [{ access: "no", bus: "yes", foot: "no" }, false, false],
    [{ access: "private", name: "Rue A" }, true, false],
    [{ access: "private", name: "Rue A", highway: "footway" }, false, false],
    [{ highway: "trunk" }, false, false],
    [{ highway: "trunk", sidewalk: "both" }, true, false],
    [{ highway: "motorway_link" }, false, false],
    [{ highway: "platform" }, false, false],
    [{ highway: "construction" }, false, false],
  ];
  for (const [tags, foot, bike] of cases) {
    const s = block(tags);
    // Interdite, il faut contourner le pâté.
    const south = (mode: Mode) => meters(s, mode, [10, 0], [290, 0]) === 280;
    assertEquals(
      [south("foot"), south("bike")],
      [foot, bike],
      JSON.stringify(tags),
    );
  }
});

Deno.test("anchor : ignore les îlots et les rues à plus de 300 m", () => {
  const s = buildStreets([
    way([[1, 0, 0], [2, 300, 0], [3, 600, 0]]),
    way([[8, 100, 40], [9, 200, 40]]), // plus proche, mais reliée à rien
  ]);
  const a = place(s, "foot", [150, 50]);
  assertAlmostEquals(a.d, 50, 0.1);
  assertAlmostEquals(place(s, "bike", [300, -299]).d, 299, 0.1);
  assertEquals(anchor(s, "bike", at(300, -301)), null);
  assertEquals(anchor(s, "foot", at(90_000, 0)), null);
  assertEquals(anchor(buildStreets([]), "foot", at(0, 0)), null);
});

Deno.test("anchor : à vélo, jamais au bout d'une impasse à sens unique", () => {
  const s = buildStreets([
    way([[1, 0, 0], [2, 300, 0], [3, 300, 100], [1, 0, 0]]),
    way([[2, 300, 0], [4, 400, 0]], { oneway: "yes" }), // on y entre sans pouvoir en sortir
    way([[5, 300, 200], [3, 300, 100]], { oneway: "yes" }), // on en sort sans pouvoir y entrer
  ]);
  assertAlmostEquals(place(s, "foot", [380, 0]).d, 0, 1);
  assertAlmostEquals(place(s, "bike", [380, 0]).d, 80, 1);
  assertAlmostEquals(place(s, "bike", [300, 180]).d, 80, 1);
});

Deno.test("distances : écarts à la rue compris, null au-delà de maxM ou sans point placé", () => {
  const s = buildStreets([way([[1, 0, 0], [2, 300, 0], [3, 600, 0]])]);
  const from = place(s, "foot", [100, 20]);
  const same = place(s, "foot", [250, -30]), next = place(s, "foot", [500, 10]);
  const found = distances(s, "foot", from, [same, null, next], 1000);
  assertAlmostEquals(found[0]!, 20 + 150 + 30, 0.1);
  assertEquals(found[1], null);
  assertAlmostEquals(found[2]!, 20 + 400 + 10, 0.1);
  assertEquals(distances(s, "foot", from, [same, next], 429).map(Boolean), [
    true,
    false,
  ]);
  assertEquals(distances(s, "foot", from, [same], 199), [null]);
  assertEquals(route(s, "foot", from, next, 429), null);
});

Deno.test("route : part et arrive aux points d'origine, en passant par les carrefours", () => {
  const s = block({ oneway: "yes" });
  const from = place(s, "bike", [200, -10]), to = place(s, "bike", [100, -10]);
  const r = route(s, "bike", from, to, 5000)!;
  const [m] = distances(s, "bike", from, [to], 5000);
  assertAlmostEquals(r.meters, m!, 1e-6);
  const round = (p: { lat: number; lng: number }) => [
    Math.round((p.lng - 6.86) * 74_950),
    Math.round((p.lat - 47.62) * 111_195),
  ];
  assertEquals([r.path[0], r.path.at(-1)], [at(200, -10), at(100, -10)]);
  assertEquals(r.path.map(round), [
    [200, -10],
    [200, 0],
    [300, 0],
    [300, 100],
    [0, 100],
    [0, 0],
    [100, 0],
    [100, -10],
  ]);
  // Même tronçon : tout droit, sans passer par un carrefour.
  assertEquals(route(s, "bike", to, from, 5000)!.path.length, 4);
});

const CLIMB = { foot: 5, wheel: 5, bike: 17 };

Deno.test("relief : seules les montées coûtent, dans le sens du trajet, sauf sur un pont ou sans altitude", () => {
  const z = (_: number, lng: number) => (lng - 6.86) * 74_950 / 10; // 10 % vers l'est
  const build = (tags = {}, relief = z) =>
    buildStreets([way([[1, 0, 0], [2, 300, 0]], tags)], relief, CLIMB);
  const s = build();
  assertEquals(meters(s, "foot", WEST, EAST), 150); // 100 m et 10 m de montée
  assertEquals(meters(s, "foot", EAST, WEST), 100);
  assertEquals(meters(s, "foot", EAST, WEST, true), 150);
  assertEquals(meters(s, "bike", [0, 0], EAST), 540);
  const [from, to] = [place(s, "foot", WEST), place(s, "foot", EAST)];
  assertAlmostEquals(route(s, "foot", from, to, 5000)!.meters, 100, 0.1); // vraie longueur
  assertEquals(meters(build({ bridge: "viaduct" }), "foot", WEST, EAST), 100);
  assertEquals(meters(build({ tunnel: "no" }), "foot", WEST, EAST), 150);
  const unknown = build({}, (a, lng) => lng > 6.861 ? NaN : z(a, lng));
  assertEquals(meters(unknown, "foot", WEST, EAST), 100);
});

/**
 * Calcul de référence : les points sont insérés dans leur rue la plus proche, puis Floyd-Warshall entre tous les nœuds.
 * Renvoie la distance de chaque point à chaque autre, Infinity sans chemin. `z` : altitude des carrefours.
 */
function naive(
  ways: Way[],
  mode: "foot" | "bike",
  points: XY[],
  z: (lat: number, lng: number) => number,
) {
  const ids = [...new Set(ways.flatMap((w) => w.nodes))];
  const n = ids.length + points.length;
  const d = Array.from(
    { length: n },
    (_, i) => Array.from({ length: n }, (_, j) => i === j ? 0 : Infinity),
  );
  const streets = ways
    .filter((w) => mode === "foot" || w.tags.highway !== "steps")
    .map(({ nodes, geometry: [a, b], tags }) => ({
      a: toXY(a.lat, a.lon),
      b: toXY(b.lat, b.lon),
      ab: mode === "foot" || tags.oneway !== "-1",
      ba: mode === "foot" || tags.oneway !== "yes",
      rise: z(b.lat, b.lon) - z(a.lat, a.lon),
      on: nodes.map((id, t) => ({ t, node: ids.indexOf(id) })),
    }));
  const offsets = points.map(([x, y], i) => {
    const p = toXY(at(x, y).lat, at(x, y).lng);
    const [first] = streets
      .map((street) => ({ street, ...project(p, street.a, street.b) }))
      .sort((u, v) => u.d - v.d);
    first.street.on.push({ t: first.t, node: ids.length + i });
    return first.d;
  });
  for (const { a, b, ab, ba, rise, on } of streets) {
    on.sort((u, v) => u.t - v.t);
    for (let i = 1; i < on.length; i++) {
      const [u, v] = [on[i - 1], on[i]], part = v.t - u.t;
      const cost = (up: number) =>
        part * (gap(a, b) + CLIMB[mode] * Math.max(0, up));
      if (ab || !part) {
        d[u.node][v.node] = Math.min(d[u.node][v.node], cost(rise));
      }
      if (ba || !part) {
        d[v.node][u.node] = Math.min(d[v.node][u.node], cost(-rise));
      }
    }
  }
  for (let k = 0; k < n; k++) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        d[i][j] = Math.min(d[i][j], d[i][k] + d[k][j]);
      }
    }
  }
  return points.map((_, i) =>
    points.map((_, j) =>
      offsets[i] + d[ids.length + i][ids.length + j] + offsets[j]
    )
  );
}

Deno.test("distances et route : identiques à un calcul naïf sur de petits réseaux au hasard", () => {
  const random = seeded(7), pick = (n: number) => Math.floor(random() * n);
  const spot = (): XY => [random() * 600, random() * 600];
  const maxM = 1000;
  const seen = { found: 0, far: 0 };
  for (let round = 0; round < 80; round++) {
    const nodes = Array.from({ length: 4 + pick(8) }, spot);
    const ways: Way[] = [];
    const link = (i: number, j: number, tags: Record<string, string>) =>
      ways.push(way([[i, ...nodes[i]], [j, ...nodes[j]]], tags));
    const oneway = () => ({ oneway: ["yes", "-1", "no"][pick(3)] });
    // Une boucle qui se parcourt au moins dans un sens, pour aller de partout à partout, puis des rues et des escaliers en plus.
    nodes.forEach((_, i) => {
      const j = (i + 1) % nodes.length;
      if (pick(2)) link(i, j, { oneway: pick(2) ? "yes" : "no" });
      else link(j, i, { oneway: "-1" });
    });
    for (let k = 0; k < nodes.length; k++) {
      const i = pick(nodes.length), j = pick(nodes.length);
      if (i !== j) link(i, j, pick(3) ? oneway() : { highway: "steps" });
    }
    const points = Array.from({ length: 6 }, (): XY => {
      const [x, y] = nodes[pick(nodes.length)];
      return [x + pick(200) - 100, y + pick(200) - 100];
    });
    // Un réseau sur deux est vallonné.
    const z = (lat: number, lng: number) =>
      round % 2 * (20 * Math.sin(lat * 1500) + 15 * Math.cos(lng * 900));
    const s = buildStreets(ways, z, CLIMB);
    for (const mode of ["foot", "bike"] as const) {
      const expected = naive(ways, mode, points, z);
      const anchors: Anchor[] = points.map((p) => place(s, mode, p));
      const same = (found: number | null, wanted: number, what: string) => {
        const where = `réseau ${round}, ${mode}, ${what}`;
        if (wanted > maxM) assertEquals(found, null, where);
        else {
          assert(found !== null, where);
          assertAlmostEquals(found, wanted, 1e-3, where); // pentes en float32
        }
        seen[wanted > maxM ? "far" : "found"]++;
      };
      anchors.forEach((from, i) => {
        const there = distances(s, mode, from, anchors, maxM);
        const back = distances(s, mode, from, anchors, maxM, true);
        anchors.forEach((to, j) => {
          same(there[j], expected[i][j], `${i} → ${j}`);
          same(back[j], expected[j][i], `${j} → ${i} à rebours`);
          const r = route(s, mode, from, to, maxM);
          assertEquals(r === null, there[j] === null);
          if (!r) return;
          if (round % 2) assert(r.meters <= there[j]! + 1e-3);
          else assertAlmostEquals(r.meters, there[j]!, 1e-6);
          const xy = r.path.map((p) => toXY(p.lat, p.lng));
          const length = xy.reduce(
            (m, p, k) => k ? m + gap(xy[k - 1], p) : 0,
            0,
          );
          assertAlmostEquals(length, r.meters, 0.2 * xy.length); // points arrondis à 0,1 m
        });
      });
    }
  }
  assert(seen.found > 1000 && seen.far > 1000, JSON.stringify(seen));
});
