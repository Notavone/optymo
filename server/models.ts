import { deserialize, serialize } from "node:v8";
import { type BikeChance, type BikeMl, emptyBikeMl } from "./bikeMl.ts";
import { type BikeModel, trainBikeModel } from "./bikePredictor.ts";
import { emptyMl, type MlModel } from "./features.ts";
import { emptyModel, type Model } from "./predictor.ts";

// Derniers modèles entraînés, relus au démarrage. Format v8 et non JSON : il garde les Map et les NaN.
const MODELS_FILE = "data/models.bin";

export type Models = {
  model: Model;
  ml: MlModel;
  bikeModel: BikeModel;
  bikeMl: BikeMl;
  bikeChance: BikeChance;
  at: string; // fin de l'entraînement, ISO
};

/** Fichier provisoire puis renommage : un arrêt en pleine écriture ne laisse pas une copie tronquée. */
export function saveModels(models: Models, file = MODELS_FILE) {
  Deno.writeFileSync(`${file}.tmp`, serialize(models));
  Deno.renameSync(`${file}.tmp`, file);
}

/** Modèles enregistrés ; vides (distance / vitesse) sans fichier lisible. Un champ ajouté depuis prend sa valeur vide. */
export function loadModels(file = MODELS_FILE): Models {
  let saved: Partial<Models> = {};
  try {
    saved = deserialize(Deno.readFileSync(file));
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) {
      console.error("modèles enregistrés :", (e as Error).message);
    }
  }
  return {
    model: { ...emptyModel(), ...saved.model },
    ml: { ...emptyMl(), ...saved.ml },
    bikeModel: { ...trainBikeModel([]), ...saved.bikeModel },
    bikeMl: { ...emptyBikeMl(), ...saved.bikeMl },
    bikeChance: saved.bikeChance ?? new Map(),
    at: saved.at ?? new Date().toISOString(),
  };
}
