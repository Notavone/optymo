import { assertEquals } from "@std/assert";
import { type Call, type Leave, liveText, nextLeave } from "./depart.ts";
import { type BusLeg, nextStep, type TripLeg } from "./trips.ts";

const NOON = Date.parse("2026-12-31T11:00:00.000Z"), MIN = 60_000; // 12:00 à Paris
const iso = (min: number) => new Date(NOON + min * MIN).toISOString();
const bus = (dep: number, margin = 2, live = true) =>
  ({
    kind: "bus",
    ligne: "2",
    course: "Bavilliers",
    pupitre: live ? "12" : null,
    start: iso(dep),
    end: iso(dep + 10),
    margin: margin * 60,
    stops: [{ nom: "République" }, { nom: "Rome" }],
  }) as BusLeg;
const walk = (from: number, to: number) =>
  ({
    kind: "walk",
    start: iso(from),
    end: iso(to),
    to: "République",
  }) as TripLeg;
/** 5 min à pied, 2 min d'attente, puis le bus à `dep` ; départ à `dep` - 7. */
const trip = (dep: number, live = true) => ({
  start: iso(dep - 7),
  legs: [walk(dep - 7, dep - 2), bus(dep, 2, live)],
});

/** Trajets (minute, trajet connu à ce moment) l'un après l'autre : « minute genre » des alertes montrées, « genre>heure » si programmées. */
function run(
  steps: [number, Parameters<typeof nextLeave>[1]][],
  ahead: boolean,
) {
  let leave: Leave | null = null;
  const all: Call[] = [], out: string[] = [];
  for (const [min, t] of steps) {
    const r = nextLeave(leave, t, NOON + min * MIN, ahead);
    leave = r.leave;
    all.push(...r.calls);
    for (const c of r.calls) {
      out.push(
        c.at === null
          ? `${min} ${c.kind}`
          : `${min} ${c.kind}>${(c.at - NOON) / MIN}`,
      );
    }
  }
  return { out, all };
}

Deno.test("départ : trois alertes programmées, que le téléphone fait sonner seul", () => {
  const t = trip(47); // départ à 40
  const plan = ["0 ouvrez>10", "0 preparez>30", "0 partez>40"];
  const steps = [0, 9, 10, 30, 35, 40, 45].map((m): [number, typeof t] => [
    m,
    t,
  ]);
  assertEquals(run(steps, true).out, plan);
  assertEquals(run(steps, false).out, [...plan, "30 preparez", "40 partez"]);
  assertEquals(
    run(steps, true).all[2].body,
    "Ligne 2 vers Bavilliers à 12:47, arrêt République, à 5 min de chemin. Heure prévue en direct.",
  );
});

Deno.test("départ : suivi trop tard, ou application fermée à l'heure dite : rien de périmé", () => {
  assertEquals(run([[36, trip(47)], [37, trip(47)]], true).out, [
    "36 partez>40",
  ]);
  assertEquals(run([[36, trip(47)], [44, trip(47)]], false).out, [
    "36 partez>40",
  ]);
});

Deno.test("départ : un bus en avance fait partir tout de suite, même si l'alerte était programmée plus tard", () => {
  assertEquals(run([[36, trip(47)], [38, trip(44)]], true).out, [
    "36 partez>40",
    "38 partez",
  ]);
  // Avancé de 5 min d'un coup : 3 min après la nouvelle heure, il faut encore le dire.
  for (const ahead of [true, false]) {
    assertEquals(run([[36, trip(47)], [38, trip(42)]], ahead).out, [
      "36 partez>40",
      "38 partez",
    ]);
  }
});

Deno.test("départ : parti à l'heure, application rouverte en chemin : rien n'est raté", () => {
  const on = [44, 45, 46, 46.5].map((m): [number, ReturnType<typeof trip>] => [
    m,
    trip(47),
  ]);
  assertEquals(run([[36, trip(47)], ...on], true).out, ["36 partez>40"]);
  assertEquals(run(on, true).out, []); // suivi seulement en chemin
});

Deno.test("départ : bus trouvé en direct à la même heure : l'alerte programmée le dit", () => {
  const { out, all } = run([[32, trip(47, false)], [33, trip(47)], [
    34,
    trip(47),
  ]], true);
  assertEquals(out, ["32 partez>40", "33 partez>40"]);
  assertEquals(all.map((c) => c.body.includes("Heure prévue en direct")), [
    false,
    true,
  ]);
});

Deno.test("départ : un saut ne compte que s'il dure, et le retard est dit une fois", () => {
  const on = trip(47), late = trip(54);
  // Saut d'un seul relevé : l'alerte de 40 ne bouge pas.
  assertEquals(run([[32, on], [33, late], [34, on], [36, on]], true).out, [
    "32 partez>40",
  ]);
  const { out, all } = run(
    [[32, on], [33, late], [34, late], [35, late], [36, late]],
    true,
  );
  assertEquals(out, ["32 partez>40", "35 partez>47", "35 retard"]);
  assertEquals(all[2].title, "Ligne 2 : 12:54 au lieu de 12:47");
  // Bus perdu de vue, revenu à l'horaire : l'alerte ne dit plus « en direct », et ce n'est pas un retard.
  assertEquals(
    run([[32, on], [33, trip(54, false)], [35, trip(54, false)]], true).out,
    ["32 partez>40", "33 partez>40", "35 partez>47"],
  );
});

Deno.test("départ : bus ou correspondance ratés, après confirmation et une seule fois", () => {
  // Parti à 40, 5 min de chemin : arriver 1 min après le bus est encore dans l'erreur des prévisions, 2 min non.
  const first = (dep: number) =>
    run([
      [36, trip(47)],
      [40, trip(47)],
      ...[40.5, 41.5, 42.6, 42.8].map((
        m,
      ): [number, ReturnType<typeof trip>] => [m, trip(dep)]),
    ], true).out.filter((c) => c.includes("rate"));
  assertEquals(first(44), []);
  assertEquals(first(43), ["42.6 rate"]);
  const change = (margin: number) => ({
    start: iso(0),
    legs: [bus(5), walk(15, 16), bus(20, margin)],
  });
  const steps = (m: number) =>
    [1, 2, 3, 4].map((t): [number, ReturnType<typeof change>] => [
      t,
      change(m),
    ]);
  assertEquals(run(steps(-3), true).out, ["3 rate"]);
  assertEquals(run(steps(1), true).out, []);
});

Deno.test("bulle : l'heure du bus pendant la marche, « en direct » seulement si elle est suivie et récente", () => {
  const text = (min: number, live: boolean, fresh: boolean) => {
    const { legs } = trip(47, live);
    return liveText(nextStep({ legs }, NOON + min * MIN)!, legs, fresh);
  };
  assertEquals(
    text(30, true, true),
    "marcher jusqu'à République, ligne 2 à 12:47 en direct",
  );
  assertEquals(
    text(30, true, false),
    "marcher jusqu'à République, ligne 2 à 12:47",
  );
  assertEquals(
    text(42, true, true),
    "ligne 2 vers Bavilliers, à République, en direct",
  );
  assertEquals(
    text(42, false, true),
    "ligne 2 vers Bavilliers, à République",
  );
  assertEquals(text(50, true, true), "descendre à Rome");
});
