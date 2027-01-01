// L'application ouvre le site en ligne : un déploiement y arrive sans la réinstaller. Son adresse n'est jamais écrite dans le dépôt :
// OPTYMO_HOST (sans https://), ou OPTYMO_URL pour un serveur local (essai.js).
const { OPTYMO_HOST, OPTYMO_URL = OPTYMO_HOST && `https://${OPTYMO_HOST}` } = process.env;
if (!OPTYMO_URL) throw new Error("OPTYMO_HOST manque : l'adresse du site, sans https://");

module.exports = {
  appId: "app.optymouais",
  appName: "Optymouais",
  webDir: "www",
  server: { url: OPTYMO_URL, errorPath: "index.html", cleartext: OPTYMO_URL.startsWith("http:") },
  // Sans ce pont, Android n'envoie plus les positions à la page après 5 min en arrière-plan.
  android: { useLegacyBridge: true },
  // L'iPhone ne garde les pages hors connexion (service worker) que pour les domaines de WKAppBoundDomains (Info.plist).
  ios: { limitsNavigationsToAppBoundDomains: true },
};
