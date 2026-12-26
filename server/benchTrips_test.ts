import { assert, assertEquals } from "@std/assert";
import { closeTo, verdict, wilson } from "./benchTrips.ts";

Deno.test("trajet comparé à celui de Google : équivalent, proche ou autre", () => {
  const google = { lines: ["2"], start: 10, end: 30 };
  const is = (lines: string[], start: number, end: number, arriveBy = false) =>
    verdict({ lines, start, end }, google, arriveBy);
  assertEquals(is(["2"], 5, 35), "=");
  assertEquals(is(["2"], 4, 29), "~"); // parti trop tôt, mais arrivé à temps
  assertEquals(is(["3"], 8, 33), "~"); // autre ligne
  assertEquals(is(["3"], 8, 33.5), "x"); // plus de 5 min de plus que Google
  assertEquals(is(["3"], 12, 36), "x"); // arrivé trop tard
  assertEquals(is(["2", "3"], 10, 30), "x"); // un bus de plus
  assertEquals(is([], 10, 30), "x"); // à pied
  assertEquals(is(["3"], 12, 36, true), "~"); // « arriver à » : le départ compte
  assertEquals(is(["3"], 16, 30, true), "x");
});

Deno.test("durée proche, et intervalle d'un taux", () => {
  assert(closeTo(8, 6, 0.1) && !closeTo(8.1, 6, 0.1)); // 2 min
  assert(closeTo(55, 50, 0.1) && !closeTo(55.1, 50, 0.1)); // 10 %
  const [a, b] = wilson(56, 70);
  assertEquals([a.toFixed(2), b.toFixed(2)], ["0.69", "0.88"]);
});
