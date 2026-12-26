import { assertEquals } from "@std/assert";
import { bikeFromQr } from "./bikeCode.ts";

Deno.test("QR code d'un vélo : son numéro, et rien pour les autres", () => {
  // Contenu relevé sur le vélo 116022.
  assertEquals(
    bikeFromQr("https://www.thisebike.com/?bike_id=116022"),
    "116022",
  );
  for (
    const other of [
      "",
      "116022",
      "https://www.thisebike.com/",
      "https://www.thisebike.com/?bike_id=../stats",
      "https://exemple.fr/?bike_id=116022",
      "https://thisebike.com.exemple.fr/?bike_id=116022",
    ]
  ) assertEquals(bikeFromQr(other), null, other);
});
