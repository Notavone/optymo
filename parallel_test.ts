import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { bundle, layout, offsetPath, type XY } from "./parallel.ts";

// Carte d'essai en mètres, 1 px = 1 m, y vers le nord dans `path`, vers le bas à l'écran.
const KY = 111195, KX = KY * Math.cos(47.62 * Math.PI / 180);
const path = (...pts: XY[]) =>
  pts.map(([x, y]) => ({ lat: y / KY, lng: x / KX }));
const line = (ligne: string, ...pts: XY[]) => ({ ligne, path: path(...pts) });
const screen = (
  p: { lat: number; lng: number },
): XY => [p.lng * KX, -p.lat * KY];
const W = 4;
const draw = (...lines: ReturnType<typeof line>[]) =>
  layout(bundle(lines), screen, W);
/** Ordonnées (vers le nord) où les traits d'une ligne coupent la verticale x. */
const north = (strokes: ReturnType<typeof draw>, ligne: string, x: number) =>
  strokes.filter((s) => s.ligne === ligne).flatMap((s) => s.parts).flatMap((
    p,
  ) =>
    p.slice(1).flatMap((b, i) => {
      const a = p[i];
      if ((a[0] <= x) === (b[0] <= x)) return [];
      return [-(a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]))];
    })
  );
const near = (got: number[], want: number[]) => {
  assertEquals(got.length, want.length, `${got} au lieu de ${want}`);
  got.forEach((g, i) => assertAlmostEquals(g, want[i], 0.05));
};

Deno.test("parallel : même rue, sommets différents, une place chacune", () => {
  const s = draw(
    line("1", [0, 0], [100, 0.2], [300, 0]),
    line("2", [0, 0], [200, 0], [300, 0]),
  );
  for (const x of [50, 150, 250]) {
    const [a] = north(s, "1", x), [b] = north(s, "2", x);
    assertAlmostEquals(Math.abs(a - b), W, 0.3);
  }
});

Deno.test("parallel : une ligne en sens inverse garde son côté", () => {
  const s = draw(
    line("1", [0, 0], [100, 0], [200, 0], [300, 0]),
    line("2", [300, 0], [150, 0], [0, 0]),
  );
  for (const x of [10, 120, 290]) {
    near(north(s, "1", x), [2]);
    near(north(s, "2", x), [-2]);
  }
});

Deno.test("parallel : aller et retour d'une ligne, un seul trait au milieu de la rue", () => {
  const s = draw(
    line("1", [0, 0], [300, 0]),
    line("1", [300, 0], [100, 0], [0, 0]),
  );
  near(north(s, "1", 150), [0]);
});

Deno.test("parallel : un croisement ne décale rien", () => {
  const s = draw(
    line("1", [0, 0], [150, 0], [300, 0]),
    line("2", [150, -100], [150, 0], [150, 100]),
  );
  for (const x of [50, 149, 200]) near(north(s, "1", x), [0]);
});

Deno.test("parallel : la ligne qui part à gauche est déjà à gauche, à l'arrivée comme au départ", () => {
  const s = draw(
    line("1", [0, 0], [200, 0], [200, -200]),
    line("2", [0, 0], [200, 0], [200, 200]),
  );
  near(north(s, "2", 100), [2]);
  near(north(s, "1", 100), [-2]);
  const t = draw(
    line("1", [0, -200], [0, 0], [200, 0]),
    line("2", [0, 200], [0, 0], [200, 0]),
  );
  near(north(t, "2", 100), [2]);
});

Deno.test("parallel : l'ordre tient dans un virage", () => {
  const s = draw(
    line("1", [0, 0], [200, 0], [200, 200], [0, 200]),
    line("2", [0, 200], [200, 200], [200, 0], [0, 0]),
  );
  // Extérieur du virage en bas = extérieur en haut.
  const [lo, hi] = north(s, "1", 100).sort((a, b) => a - b);
  assertAlmostEquals(lo, 200 - hi, 0.05);
  assertAlmostEquals(Math.abs(lo), 2, 0.05);
});

Deno.test("parallel : de 3 à 2 lignes, chaque trait reste continu et aucun ne se recouvre", () => {
  const s = draw(
    line("1", [0, 0], [200, 0], [400, 0]),
    line("2", [0, 0], [200, 0], [400, 0]),
    line("3", [0, 0], [200, 0], [200, -200]),
  );
  for (const l of ["1", "2", "3"]) {
    assertEquals(s.find((x) => x.ligne === l)!.parts.length, 1);
  }
  near(["1", "2", "3"].flatMap((l) => north(s, l, 100)).sort((a, b) => a - b), [
    -4,
    0,
    4,
  ]);
  near(["1", "2"].flatMap((l) => north(s, l, 300)).sort((a, b) => a - b), [
    -2,
    2,
  ]);
  // La plus à droite est celle qui part à droite.
  near(north(s, "3", 100), [-4]);
});

Deno.test("parallel : chaussées opposées, même ordre de gauche à droite", () => {
  const loop: XY[] = [[0, 0], [400, 0], [400, 10], [0, 10]];
  const s = draw(line("1", ...loop), line("2", ...loop));
  const [a, b] = [north(s, "1", 200), north(s, "2", 200)];
  assertEquals(Math.sign(a[0] - b[0]), Math.sign(a[1] - b[1]));
});

Deno.test("parallel : au-delà de 5 lignes, le faisceau garde sa largeur", () => {
  const s = draw(
    ...Array.from({ length: 10 }, (_, i) => line(String(i), [0, 0], [300, 0])),
  );
  assertEquals(new Set(s.map((x) => x.width)), new Set([W / 2]));
  const ys = s.flatMap((x) => north(s, x.ligne, 150));
  assertAlmostEquals(Math.max(...ys) - Math.min(...ys), 9 * W / 2, 0.05);
});

Deno.test("offsetPath : bonne distance, sans pointe dans un virage serré", () => {
  const { points } = offsetPath([[0, 0], [100, 0], [0, 10]], [6, 6], [2, 2]);
  assert(
    points.every((p) => Math.hypot(Math.max(0, p[0] - 100), 0) < 12),
    JSON.stringify(points),
  );
  const right = offsetPath([[0, 0], [100, 0]], [5], [2]).points;
  assertEquals(right.map((p) => p[1]), [5, 5]);
});
