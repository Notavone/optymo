import { assertEquals } from "@std/assert";
import { daySummary, freeDocks, isUnsafe, lasting, nearest } from "./bikes.ts";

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

Deno.test("nearest : les stations retenues, de la plus proche à la plus lointaine", () => {
  const at = (nom: string, lng: number, available: number | null) => ({
    nom,
    lat: 47.64,
    lng,
    available,
    capacity: 10,
  });
  const all = [at("loin", 6.9, 5), at("vide", 6.861, 0), at("près", 6.862, 2)];
  const found = nearest(
    all,
    { lat: 47.64, lng: 6.86 },
    (s) => s.available! >= 2,
  );
  assertEquals(found.map(({ s, m }) => [s.nom, Math.round(m)]), [
    ["près", 150],
    ["loin", 2997],
  ]);
  assertEquals([at("", 0, 4), at("", 0, 12), at("", 0, null)].map(freeDocks), [
    6,
    0,
    null,
  ]);
});

Deno.test("isUnsafe : la pièce compte, pas la zone", () => {
  assertEquals(
    [
      "Frein avant ne fonctionne pas",
      "Avant › Frein : cassé",
      "Guidon et commandes › Guidon : desserré ou a du jeu",
      "Guidon et commandes › Sonnette : cassé",
      "Avant › Panier : autre — touche le Frein : cassé",
      "Pneu crevé ou dégonflé",
    ].map(isUnsafe),
    [true, true, true, false, false, false],
  );
});
