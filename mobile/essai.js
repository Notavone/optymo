// Faux serveur pour essayer l'application sans attendre un vrai bus, sur ce PC (émulateur Android) ou sur le Mac de GitHub
// (.github/workflows/applications.yml) : le site construit (`npm run build` à la racine), et un trajet de 9 min, deux bus vers l'est à 8 m/s,
// qui commence à la première ouverture. L'application se construit avec OPTYMO_URL=http://localhost:8010.
// `node mobile/essai.js [suivi]` ; « suivi » : le trajet est déjà suivi à l'ouverture. POST /fini : plus aucun trajet suivi.
const { createServer } = require("node:http");
const { readFile } = require("node:fs/promises");
const { extname, join, normalize } = require("node:path");

const PORT = 8010, DIST = join(__dirname, "..", "dist");
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const FROM = { lat: 47.638, lng: 6.846 }, V = 8 / 75_010; // degrés de longitude par seconde, à cette latitude
let mode = "", start = null, followed = process.argv[2] === "suivi";

const at = (s) => ({ lat: FROM.lat, lng: FROM.lng + s * V });
const iso = (s) => new Date(start + s * 1000).toISOString();
const line = (...times) => times.map((s) => [at(s).lat, at(s).lng]);
const walk = (a, b, path, to) => ({ kind: "walk", start: iso(a), end: iso(b), meters: (b - a) * 8, path, approx: false, to });
const bus = (ligne, course, path, times, names) => ({
  kind: "bus", ligne, course, pupitre: null, run: { id: `essai-${ligne}`, midnight: 0, on: 0, off: times.length - 1 },
  start: iso(times[0]), end: iso(times.at(-1)), path, margin: 60, tight: false, next: null,
  stops: times.map((s, i) => ({ ...at(s), nom: names[i], code: null, at: iso(s) })),
});
function answer() {
  start ??= Date.now();
  const legs = [
    walk(0, 60, 0, "Madrid"), bus("1", "Valdoie", 1, [60, 120, 180, 240], ["Madrid", "Lisbonne", "Rome", "Athènes"]),
    bus("2", "Bessoncourt", 2, [300, 390, 480], ["Athènes", "Dublin", "Oslo"]), walk(480, 540, 3, null),
  ];
  return {
    trips: [{ id: "essai", key: "essai", start: iso(0), end: iso(540), walk: 120, bike: 0, legs, disruptions: [] }],
    paths: [line(0, 60), line(60, 120, 180, 240), line(300, 390, 480), line(480, 540)], timetable: true,
  };
}
const place = (s, nom) => `${at(s).lat.toFixed(5)},${at(s).lng.toFixed(5)},${nom}`;
const PARTS = [place(0, "Départ"), place(540, "Arrivée"), "now__bus-pied_2", "essai", "essai"];
/** Dans la page : ouvre le trajet, suivi ou non. Toujours le même texte, car le service worker garde la page. */
const open = `<script>{
  let vu = "";
  setInterval(async () => {
    const t = (document.querySelector("main")?.innerText ?? "").split("\\n").filter((l) => /osition|otification|utoris|églages|prévenu/.test(l)).join(" / ");
    if (t !== vu) { vu = t; fetch("/journal", { method: "POST", body: t }); }
    const m = await (await fetch("/mode")).json();
    if (m === "sans-notif") Capacitor.Plugins.LocalNotifications.requestPermissions = async () => ({ display: "granted" });
    if (m) [...document.querySelectorAll("button")].find((b) => /^Autoriser/.test(b.textContent))?.click();
  }, 700);
  const essai = new XMLHttpRequest();
  try { essai.open("GET", "/api/essai", false); essai.send(); } catch {}
  const { hash, suivi } = JSON.parse(essai.responseText || "{}");
  if (hash) location.hash = hash;
  if (suivi) {
    if (JSON.parse(localStorage.getItem("optymo-suivi"))?.start !== suivi.start) localStorage.setItem("optymo-suivi", JSON.stringify(suivi));
  } else if (hash === "") localStorage.removeItem("optymo-suivi");
}</script>`;

/** Ce que le site demande ; le reste est une liste vide. */
function api(url) {
  if (url === "/api/trips") return answer();
  if (url === "/api/auth/me") return { username: "essai", favorites: { stops: [], bikes: [], lines: [] }, places: { maison: null, travail: null }, repeats: [] };
  if (url === "/api/service") return null;
  if (url !== "/api/essai") return [];
  const [{ start, end }] = answer().trips;
  if (followed === null) return { hash: "" };
  return { start, hash: `#/carte/trajet/${PARTS.map(encodeURIComponent).join("/")}`, suivi: followed && { parts: PARTS, start, end, here: null, id: "essai" } };
}

createServer(async (req, res) => {
  const url = req.url.split("?")[0];
  let body = "";
  for await (const chunk of req) body += chunk;
  const send = (status, type, content) => res.writeHead(status, { "Content-Type": type }).end(content);
  if (url === "/fini") followed = null;
  if (req.method !== "GET" || url === "/sw.js") console.log(new Date().toLocaleTimeString("fr-FR"), req.method, url, body.slice(0, 900), `[${(req.headers["user-agent"] ?? "").slice(0, 24)}]`);
  if (url.startsWith("/mode/")) { mode = url.slice(6); return send(200, "text/plain", ""); }
  if (url === "/mode") { const m = mode; mode = ""; return send(200, "application/json", JSON.stringify(m)); }
  if (url === "/journal") return send(200, "text/plain", "");
  if (url === "/api/live") return send(404, "text/plain", ""); // le site interroge alors chaque route
  if (url.startsWith("/api/") || url === "/fini") return send(200, "application/json", JSON.stringify(api(url)));
  const file = normalize(join(DIST, url === "/" ? "index.html" : url));
  if (!file.startsWith(DIST)) return send(403, "text/plain", "");
  try {
    const content = await readFile(file);
    send(200, TYPES[extname(file)] ?? "application/octet-stream", url === "/" ? String(content).replace("<head>", `<head>${open}`) : content);
  } catch { send(404, "text/plain", ""); }
}).listen(PORT, () => console.log(`http://localhost:${PORT}`));
