import { setTheme, type Theme, useTheme } from "../lib/theme.ts";
import { card } from "./ui.tsx";

const THEMES: { theme: Theme; label: string; info?: string }[] = [
  { theme: "auto", label: "Automatique", info: "suit le réglage de votre appareil" },
  { theme: "clair", label: "Clair" },
  { theme: "sombre", label: "Sombre" },
];

/** Thème clair ou sombre : une section de la page Compte, avec ou sans compte. */
export default function ThemeSettings() {
  const current = useTheme();
  return (
    <section className={`${card} mt-4`}>
      <h2 id="theme" className="text-2xl">Apparence</h2>
      <p className="mt-1 text-ardoise">Ce choix reste sur cet appareil.</p>
      <div role="radiogroup" aria-labelledby="theme" className="mt-3">
        {THEMES.map(({ theme, label, info }) => (
          <label key={theme} className="flex min-h-11 cursor-pointer items-center gap-3">
            <input type="radio" name="theme" checked={current === theme} onChange={() => setTheme(theme)} className="size-4 shrink-0 accent-azur-600" />
            <span>{label}{info && <span className="text-ardoise">, {info}</span>}</span>
          </label>
        ))}
      </div>
    </section>
  );
}
