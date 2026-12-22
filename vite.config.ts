import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = import.meta.dirname.replaceAll("\\", "/");

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: { "/api": `http://localhost:${process.env.OPTYMO_PORT || 8000}` },
    // Le reste du dépôt ne doit jamais être servi : data/ contient la base (comptes) et la clé HTTPS.
    fs: { allow: ["index.html", "src", "shared", "node_modules"] },
    // La base change sans arrêt, et .claude/worktrees contient d'autres copies du dépôt.
    watch: { ignored: [`${root}/data/**`, `${root}/.claude/**`] },
  },
});
