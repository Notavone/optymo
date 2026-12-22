import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // fs.allow : arrivals.ts importe l'appariement du serveur (../accuracy.ts).
  server: { proxy: { "/api": `http://localhost:${process.env.OPTYMO_PORT || 8000}` }, fs: { allow: [".."] } },
});
