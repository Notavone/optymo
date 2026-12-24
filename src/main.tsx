import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/barlow/latin-400.css";
import "@fontsource/barlow/latin-500.css";
import "@fontsource/barlow/latin-600.css";
import "@fontsource/barlow-semi-condensed/latin-600.css";
import "@fontsource/barlow-semi-condensed/latin-700.css";
import "leaflet/dist/leaflet.css";
import "./styles.css";
import App from "./App.tsx";
import Crash from "./components/Crash.tsx";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Crash><App /></Crash>
  </StrictMode>,
);

// Absent hors HTTPS (sauf localhost). Pas en développement : il garderait de vieux fichiers.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch((e) => console.error("service worker :", e));
}
