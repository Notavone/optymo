import { assertEquals } from "@std/assert";
import { daySummary, lasting } from "./bikes.ts";

Deno.test("daySummary : extrêmes et temps vide, sans compter un trou de collecte", () => {
  const at = (min: number, available: number) => ({
    at: new Date(Date.UTC(2026, 11, 30, 8, min)).toISOString(),
    available,
  });
  assertEquals(daySummary([]), null);
  assertEquals(
    daySummary([at(0, 3), at(2, 0), at(4, 0), at(6, 2), at(8, 0), at(40, 5)]),
    { min: 0, max: 5, emptyMs: 4 * 60_000 },
  );
});

Deno.test("lasting : minutes, heures puis jours", () => {
  const min = 60_000;
  assertEquals(
    [0, 40 * min, 60 * min, 70 * min, 65 * min, 47 * 60 * min].map(lasting),
    [
      "1 min",
      "40 min",
      "1 h",
      "1 h 10",
      "1 h 05",
      "47 h",
    ],
  );
  assertEquals(lasting(6.9 * 1440 * min), "6 jours");
});
