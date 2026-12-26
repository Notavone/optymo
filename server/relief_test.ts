import { assertAlmostEquals, assertEquals } from "@std/assert";
import { reliefOf } from "./relief.ts";

Deno.test("altitude entre les cases : exacte sur un plan incliné, inconnue au bord ou près d'une valeur absurde", () => {
  // 9 colonnes d'ouest en est (6,70 à 7,15), 4 rangées du nord au sud (47,83 à 47,40).
  const cols = 9, rows = 4;
  const lat = (row: number) => 47.83 - (row + 0.5) * 0.43 / rows;
  const lng = (col: number) => 6.70 + (col + 0.5) * 0.45 / cols;
  const cells = Float32Array.from(
    { length: cols * rows },
    (_, k) => 300 + 10 * (k % cols) + 50 * Math.floor(k / cols),
  );
  cells[8] = -99999;
  const z = reliefOf(cells, cols, rows);
  assertAlmostEquals(z(lat(2), lng(3)), 430, 1e-3);
  assertAlmostEquals(z(lat(1.5), lng(3.25)), 300 + 32.5 + 75, 1e-3);
  assertEquals(z(lat(0.5), lng(7.5)), NaN);
  assertEquals(z(47.8299, lng(3)), NaN);
  assertEquals(z(lat(1), 7.2), NaN);
});
