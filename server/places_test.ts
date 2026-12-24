import { assert, assertEquals } from "@std/assert";
import { closeSession, openSession, register, userOf } from "./accounts.ts";
import { openDb } from "./db.ts";
import { isFor } from "./accounts.ts";
import { listPlaces, removePlace, setPlace } from "./places.ts";

const GARE = { nom: "Gare de Belfort", lat: 47.6329, lng: 6.8537 };
const MAIRIE = { nom: "Place d'Armes, Belfort", lat: 47.6379, lng: 6.8636 };

Deno.test("lieux : enregistrer, remplacer, supprimer", () => {
  const db = openDb(":memory:");
  assertEquals(listPlaces(db, 1), { maison: null, travail: null });
  assert(setPlace(db, 1, { kind: "maison", ...GARE }));
  assert(setPlace(db, 1, { kind: "travail", ...MAIRIE }));
  assertEquals(listPlaces(db, 1), { maison: GARE, travail: MAIRIE });
  assert(setPlace(db, 1, { kind: "maison", ...MAIRIE }));
  assertEquals(listPlaces(db, 1), { maison: MAIRIE, travail: MAIRIE });
  removePlace(db, 1, "maison");
  removePlace(db, 1, "inconnu");
  assertEquals(listPlaces(db, 1), { maison: null, travail: MAIRIE });
});

Deno.test("lieux : hors zone, types et longueurs refusés, sans toucher au lieu enregistré", () => {
  const db = openDb(":memory:");
  assert(setPlace(db, 1, { kind: "maison", ...GARE }));
  for (
    const bad of [
      undefined,
      null,
      "x",
      GARE,
      { ...GARE, kind: "ecole" },
      { ...GARE, kind: ["maison"] },
      { ...GARE, kind: "maison", nom: "  " },
      { ...GARE, kind: "maison", nom: "x".repeat(201) },
      { ...GARE, kind: "maison", nom: { a: 1 } },
      { ...GARE, kind: "maison", lat: "47.6" },
      { ...GARE, kind: "maison", lat: null },
      { ...GARE, kind: "maison", lng: NaN },
      { ...GARE, kind: "maison", lat: 48.8566, lng: 2.3522 },
    ]
  ) assert(!setPlace(db, 1, bad));
  assertEquals(listPlaces(db, 1), { maison: GARE, travail: null });
});

Deno.test("lieux : refusés si la page est restée sur un autre compte", () => {
  const user = { id: 2, username: "basile" };
  assert(isFor(user, { username: "basile", kind: "maison", ...GARE }));
  for (
    const bad of [
      undefined,
      null,
      "basile",
      {},
      { username: "alice" },
      { username: 2 },
      { username: ["basile"] },
    ]
  ) assert(!isFor(user, bad));
});

Deno.test("favoris : refusés si la page dit un autre compte, acceptés si elle n'en dit aucun", () => {
  const user = { id: 2, username: "basile" };
  for (const ok of [{ username: "basile" }, { stops: ["a"] }, undefined]) {
    assert(isFor(user, ok, true));
  }
  for (const username of ["alice", "", null, ["basile"]]) {
    assert(!isFor(user, { username }, true));
  }
});

Deno.test("lieux : chacun les siens, plus rien sans session ni après un changement de compte", async () => {
  const db = openDb(":memory:");
  const a = (await register(db, "alice", "motdepasse1"))!;
  const b = (await register(db, "basile", "motdepasse2"))!;
  const token = openSession(db, a.id);
  setPlace(db, userOf(db, token)!.id, { kind: "maison", ...GARE });
  assertEquals(listPlaces(db, b.id), { maison: null, travail: null });
  removePlace(db, b.id, "maison");
  assertEquals(listPlaces(db, a.id).maison, GARE);
  closeSession(db, token);
  assertEquals(userOf(db, token), null);
  const other = userOf(db, openSession(db, b.id))!;
  assertEquals(listPlaces(db, other.id), { maison: null, travail: null });
});
