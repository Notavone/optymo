import { assert, assertEquals } from "@std/assert";
import { loadModels, saveModels } from "./models.ts";

// Dans data/, seul dossier où le serveur a le droit d'écrire.
Deno.test("modèles : relus à l'identique, vides sans fichier lisible", () => {
  Deno.mkdirSync("data", { recursive: true });
  const file = `data/models-test-${crypto.randomUUID()}.bin`;
  try {
    const m = loadModels(file);
    assertEquals(m.model.trainedOn, 0);
    m.model.seg.set("a|b", { ms: 60_000, n: 3 } as never);
    m.ml.gbm.trees.push({ f: [0, -1, -1], thr: [NaN, 0, 0], nanLeft: [true, false, false], left: [1, 0, 0], right: [2, 0, 0], value: [0, 0.1, -0.1] });
    m.bikeModel.all.set("st_1", 4);
    m.bikeChance.set("st_1|1", 0.9);
    saveModels(m, file);
    assertEquals(loadModels(file), m);

    // Fichier d'une version sans `slotFactor` : le champ manquant est vide, le reste est gardé.
    const { slotFactor: _, ...old } = m.model;
    saveModels({ ...m, model: old as never }, file);
    assertEquals(loadModels(file).model, m.model);

    const { bikeChance: _chance, ...before } = m; // fichier d'avant ce modèle
    saveModels(before as never, file);
    assertEquals(loadModels(file).bikeChance, new Map());

    Deno.writeTextFileSync(file, "illisible");
    assert(loadModels(file).model.seg.size === 0);
  } finally {
    Deno.removeSync(file);
  }
});
