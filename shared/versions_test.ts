import { assert, assertEquals } from "@std/assert";
import { type Change, numbered, VERSIONS } from "./versions.ts";

Deno.test("versions : chaque type avance son chiffre et remet les suivants à zéro", () => {
  const types: Change["type"][] = [
    "majeure",
    "correction",
    "ajout",
    "correction",
    "correction",
    "majeure",
  ];
  assertEquals(
    numbered(types.map((type) => ({ type, date: "", text: "" }))).map((c) =>
      c.version
    ),
    ["1.0.0", "1.0.1", "1.1.0", "1.1.1", "1.1.2", "2.0.0"],
  );
});

Deno.test("versions : la liste reste dans l'ordre des dates", () => {
  VERSIONS.slice(1).forEach((v, i) =>
    assert(v.date <= VERSIONS[i].date, `${v.version} : ${v.text}`)
  );
});
