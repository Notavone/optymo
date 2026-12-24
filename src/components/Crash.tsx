import { Component, type ReactNode } from "react";
import { restart } from "../lib/update.ts";
import { primary } from "./ui.tsx";

/** Sans lui, une erreur d'affichage laisse un écran vide (par exemple une ancienne version face à un serveur mis à jour). */
export default class Crash extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError = () => ({ failed: true });

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main role="alert" className="grid h-dvh place-content-center justify-items-center gap-4 p-6 text-center">
        <h1 className="text-2xl">L'application a rencontré un problème</h1>
        <p>Redémarrez-la : si une mise à jour est prête, elle sera installée.</p>
        <button type="button" onClick={restart} className={primary}>Redémarrer</button>
      </main>
    );
  }
}
