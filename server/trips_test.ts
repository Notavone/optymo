import { assertEquals } from "@std/assert";
import { nextStep, type TripLeg } from "../shared/trips.ts";

Deno.test("nextStep : l'étape suivante d'un trajet suivi", () => {
  const at = (min: number) => new Date(min * 60_000).toISOString();
  const street = { meters: 100, path: 0, approx: false };
  const stop = (nom: string, min: number) => ({
    nom,
    code: null,
    lat: 0,
    lng: 0,
    at: at(min),
  });
  const known = { count: 5, usual: false };
  const legs: TripLeg[] = [
    { kind: "walk", start: at(10), end: at(12), to: "Gare", ...street },
    {
      kind: "bus",
      start: at(15),
      end: at(20),
      ligne: "1",
      course: "Valdoie",
      pupitre: null,
      run: { id: "x", midnight: 0, on: 0, off: 1 },
      stops: [stop("Gare", 15), stop("Clemenceau", 20)],
      path: 0,
      margin: 180,
      tight: false,
      next: null,
    },
    {
      kind: "bike",
      start: at(22),
      end: at(30),
      from: { nom: "A", code: "a", bikes: known },
      to: { nom: "B", code: "b", places: known },
      ...street,
    },
    { kind: "walk", start: at(30), end: at(33), to: null, ...street },
  ];
  const text = (min: number) => nextStep({ legs }, min * 60_000)?.text;
  assertEquals(nextStep({ legs }, 16 * 60_000)?.leg, legs[1]);
  assertEquals(text(5), "marcher jusqu'à Gare");
  assertEquals(text(11), "ligne 1 vers Valdoie, à Gare");
  assertEquals(text(13), "ligne 1 vers Valdoie, à Gare"); // à l'arrêt
  assertEquals(text(16), "descendre à Clemenceau");
  assertEquals(text(21), "prendre un vélo à A (5 vélos)");
  assertEquals(text(25), "rendre le vélo à B (5 places annoncées)");
  assertEquals(text(31), undefined);
  known.usual = true; // d'habitude seulement : aucun nombre
  assertEquals(text(21), "prendre un vélo à A");
});
