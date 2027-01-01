// La page livrée dans l'application : celle qui s'affiche quand le site ne répond pas, avec son adresse.
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { server } = require("../capacitor.config.js");

const www = join(__dirname, "..", "www");
mkdirSync(www, { recursive: true });
writeFileSync(join(www, "index.html"), readFileSync(join(__dirname, "sans-reseau.html"), "utf8").replace("ADRESSE", server.url));
