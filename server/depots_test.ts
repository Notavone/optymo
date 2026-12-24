import { assertEquals } from "@std/assert";
import { inDepot, onDuty, withoutTwin } from "./depots.ts";

Deno.test("inDepot : garé au dépôt, pas en ligne à République ni au terminus de la 55", () => {
  assertEquals(inDepot({ lat: 47.616, lng: 6.85083 }), true); // le 55 du 24/12/2026 au soir
  assertEquals(inDepot({ lat: 47.6219, lng: 6.8558 }), true);
  assertEquals(inDepot({ lat: 47.6402, lng: 6.8611 }), false);
  assertEquals(inDepot({ lat: 47.5092, lng: 6.8108 }), false); // il y attend 35 min entre deux courses
});

Deno.test("withoutTwin : le véhicule garé sous le même numéro est écarté, pas un bus qui rentre au dépôt", () => {
  const at = (time: string, lat: number, lng: number) => ({
    horodate: `2026-12-22T${time}.000Z`,
    lat,
    lng,
  });
  const parked = at("13:59:12", 47.7076, 6.9272); // le 246 du 22/12/2026
  const riding = at("13:59:00", 47.5881, 6.8876);
  assertEquals(withoutTwin([parked, riding]), [riding]);
  const home = at("18:05:00", 47.6222, 6.8566);
  const before = at("18:00:00", 47.6338, 6.854);
  assertEquals(withoutTwin([home, before]), [home, before]);
  assertEquals(withoutTwin([parked]), [parked]);
});

Deno.test("onDuty : en ligne ou à peine sorti, jamais un bus garé hors de sa ligne ni qui n'a pas encore roulé", () => {
  const line = [{ path: [{ lat: 47.6, lng: 6.85 }, { lat: 47.7, lng: 6.85 }] }];
  const t0 = Date.parse("2026-12-23T18:00:00.000Z");
  // Positions `[minutes avant, latitude, longitude]`, la plus récente d'abord.
  const trail = (...ps: [number, number, number][]) =>
    ps.map(([m, lat, lng]) => ({
      horodate: new Date(t0 - m * 60_000).toISOString(),
      lat,
      lng,
    }));
  const duty = (shapes: typeof line, ...ps: [number, number, number][]) =>
    onDuty(shapes, trail(...ps), t0);
  const home = [47.66, 6.87] as const; // à 1,5 km de la ligne
  assertEquals(duty(line, [0, 47.65, 6.85], [1, 47.64, 6.85]), true);
  assertEquals(
    duty(line, [0, 47.65, 6.85], [20, 47.65, 6.85], [30, 47.6, 6.85]),
    true,
  ); // attend au terminus
  assertEquals(duty(line, [0, 47.65, 6.855], [2, 47.65, 6.85]), true); // vient de quitter la ligne
  assertEquals(duty(line, [0, ...home], [4, 47.65, 6.85]), false);
  assertEquals(duty(line, [2.5, ...home], [3.5, 47.65, 6.85]), false); // GPS éteint en arrivant
  assertEquals(duty(line, [0, 47.65, 6.85], [50, 47.65, 6.85]), false); // garé le long de la ligne
  assertEquals(duty(line, [0, 47.65, 6.85]), false); // tout juste allumé
  assertEquals(duty([], [0, ...home], [2, 47.65, 6.85]), true); // ligne sans tracé, il roule
  assertEquals(duty([], [0, ...home], [2, ...home], [4, 47.65, 6.85]), false);
});
