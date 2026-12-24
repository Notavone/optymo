import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import {
  alongAt,
  busesAround,
  fade,
  follow,
  hasPassed,
  onPath,
} from "./busTrack.ts";
import { measure, pointAt } from "./geoUtils.ts";

// Aller-retour dans la même rue nord-sud (~1112 m par sens), affiché avec un sommet de plus et 5 m plus à l'est.
const ici = (lat: number, lng = 6.85) => ({ lat, lng });
const OPTYMO = measure([ici(47.63), ici(47.64), ici(47.63)]);
const AFFICHE = measure(
  [47.63, 47.633, 47.64, 47.63].map((lat) => ici(lat, 6.85007)),
);

Deno.test("pointAt : point et direction, borné aux extrémités du tracé", () => {
  const p = pointAt(OPTYMO, 445);
  assertAlmostEquals(p.lat, 47.634, 1e-4);
  assertAlmostEquals(p.deg, 0, 1e-6);
  assertAlmostEquals(Math.abs(pointAt(OPTYMO, 1779).deg), 180, 1e-6);
  assertAlmostEquals(
    pointAt(measure([ici(47.63), ici(47.63, 6.86)]), 100).deg,
    90,
    1e-6,
  );
  assertEquals(pointAt(OPTYMO, -50).lat, 47.63);
  assertAlmostEquals(pointAt(OPTYMO, 1e6).lat, 47.63, 1e-9);
});

Deno.test("onPath : garde le bon passage d'une rue parcourue deux fois, sans reculer", () => {
  const [aller, retour] = onPath(
    [{ along: 445, at: 0 }, { along: 1779, at: 1 }],
    OPTYMO,
    AFFICHE,
  );
  assertAlmostEquals(aller.along, 445, 2);
  assertAlmostEquals(retour.along, 1779, 2);
  const steps = onPath(
    [1000, 1100, 1112, 1125, 1300].map((along, at) => ({ along, at })),
    OPTYMO,
    AFFICHE,
  );
  steps.slice(1).forEach((s, i) => assert(s.along >= steps[i].along));
});

Deno.test("alongAt : interpole entre deux étapes, attend, et reste borné", () => {
  const steps = [
    { along: 100, at: 0 },
    { along: 100, at: 10 }, // attente au terminus
    { along: 200, at: 20 },
  ];
  assertEquals(
    [-5, 5, 15, 20, 99].map((t) => alongAt(steps, t)),
    [100, 100, 150, 200, 200],
  );
  assertEquals(alongAt([{ along: 7, at: 0 }], 50), 7);
});

Deno.test("fade : un écart se résorbe en 2 s environ, des deux côtés", () => {
  assertEquals(fade(100, 0), 100);
  assert(fade(100, 2300) < 11 && fade(-100, 2300) > -11);
  assertAlmostEquals(fade(1e5, 60_000), 0, 1e-6); // retour de mise en veille
  assertEquals([fade(0, -20 * 60_000), fade(100, -20 * 60_000)], [0, 100]); // horloge reculée : NaN vidait la page
});

Deno.test("follow : accélère ou ralentit sans reculer en roulant, revient à l'arrêt, saute au-delà de 500 m", () => {
  // Bus estimé à 20 km/h (0,56 m par pas), dont le relevé le place 150 m plus loin que sa place affichée.
  let shown = 0, target = 150, fastest = 0;
  for (let i = 0; i < 600; i++) {
    const old = shown;
    shown = follow(shown, target, target += 0.56, 100, true);
    fastest = Math.max(fastest, (shown - old) * 36); // km/h
  }
  assert(fastest < 60);
  assertAlmostEquals(shown, target, 3); // il ne traîne pas derrière son estimation
  // Estimé 30 m derrière : il ralentit. 150 m : il attend.
  const slow = follow(130, 100, 100.56, 100, true) - 130;
  assert(slow > 0 && slow < 0.56);
  assertEquals(follow(250, 100, 100.56, 100, true), 250);
  assert(follow(200, 100, 100, 100, false) < 200);
  assertEquals(follow(0, 501, 501, 100, true), 501);
  assertEquals(follow(501, 0, 0, 100, true), 0);
  assertAlmostEquals(follow(0, 100, 400, 60_000, true), 400, 2); // retour de mise en veille
});

Deno.test("hasPassed : arrêt derrière, devant, desservi deux fois, inconnu", () => {
  const stops = [["a", 0], ["b", 500], ["c", 900], ["b", 1300]].map((
    [code, along],
  ) => ({ code: String(code), along: Number(along) }));
  const passed = (code: string, along: number) => hasPassed(stops, code, along);
  assert(passed("a", 1));
  assert(!passed("c", 900)); // à l'arrêt même
  assert(passed("c", 901));
  assert(!passed("b", 901)); // il y repassera
  assert(passed("b", 1301));
  assert(!passed("z", 2000));
});

Deno.test("busesAround : sûr pour un seul bus proche et situé, sinon à confirmer", () => {
  const moi = ici(47.63);
  // 0,001° de latitude = 111 m. La position GPS brute, plus ancienne, est ailleurs.
  const bus = (lat: number) => ({ ...ici(47.7), estimated: ici(lat) });
  const proche = bus(47.631), loin = bus(47.65);
  const seul = busesAround(moi, 20, [loin, proche]);
  assertEquals(seul.found.map((x) => x.bus), [proche]);
  assertAlmostEquals(seul.found[0].m, 111, 1);
  assert(seul.sure);

  const second = bus(47.633);
  const deux = busesAround(moi, 20, [second, proche]);
  assertEquals(deux.found.map((x) => x.bus), [proche, second]);
  assert(!deux.sure);

  assert(!busesAround(moi, 300, [proche]).sure); // appareil imprécis
  assert(!busesAround(moi, 20, [second]).sure); // seul, mais à 333 m
  const horsTrace = busesAround(moi, 20, [{ ...moi, estimated: null }]);
  assertEquals([horsTrace.found.length, horsTrace.sure], [1, false]);
  assertEquals(busesAround(moi, 20, [loin]), { found: [], sure: false });
});
