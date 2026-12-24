import { assertEquals } from "@std/assert";
import { findPois } from "../shared/pois.ts";
import { parsePois } from "./pois.ts";

const node = (id: number, lat: number, tags: Record<string, string>) => ({
  type: "node",
  id,
  lat,
  lon: 6.86,
  tags,
});
const way = (id: number, lat: number, tags: Record<string, string>) => ({
  type: "way",
  id,
  center: { lat, lon: 6.86 },
  tags,
});
const text = JSON.stringify({
  elements: [
    way(8, 47.48, { name: "E.Leclerc", shop: "supermarket" }), // loin de tout arrêt
    way(9, 47.6275, { name: "Station Leclerc", amenity: "fuel" }),
    node(10, 47.633, { name: "Belfort", railway: "station" }),
    node(11, 47.6331, { name: "Café de la Gare", amenity: "cafe" }),
    node(1, 47.627, { name: "E.Leclerc", shop: "travel_agency" }),
    way(2, 47.628, { name: "E.Leclerc", shop: "supermarket" }),
    node(3, 47.6281, { name: "E.Leclerc", shop: "supermarket" }), // même magasin, dessiné deux fois
    node(4, 47.51, { name: "E.Leclerc Drive", shop: "outpost" }),
    node(5, 47.629, {
      name: "Boulangerie Léa",
      shop: "bakery",
      "addr:city": "Belfort",
    }),
    way(6, 47.643, {
      name: "Institut Universitaire de Technologie",
      short_name: "IUT",
      amenity: "university",
    }),
    node(7, 47.628, { name: "Parking Leclerc", amenity: "parking" }),
  ],
});
const pois = parsePois(text, [{ lat: 47.63, lng: 6.86 }]);
const found = (q: string) => findPois(q, pois, 8).map((p) => p.id);

Deno.test("lieux : le bâtiment avant les points, près d'un arrêt, sans doublon ni parking", () => {
  assertEquals(found("leclerc"), ["w2", "w9", "n1", "w8", "n4"]);
  assertEquals(pois.find((p) => p.id === "w2")?.type, "Supermarché");
});

Deno.test("lieux : sigle, accents, type et commune voisine", () => {
  assertEquals(found("IUT"), ["w6"]);
  assertEquals(found("institut de technologie"), ["w6"]);
  assertEquals(found("boulangerie lea"), ["n5"]);
  assertEquals(found("leclerc belfort"), ["w2", "w9", "n1"]); // le Drive est trop loin de Belfort
  assertEquals(found("supermarché"), ["w2", "w8"]);
  assertEquals(found("gare"), ["n10", "n11"]);
  assertEquals(found("introuvable"), []);
  assertEquals(found("e"), []);
});
