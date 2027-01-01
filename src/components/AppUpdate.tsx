import { useEffect, useState } from "react";
import { store, stored, usePoll } from "../lib/api.ts";
import { native } from "../lib/native.ts";
import { Icon, primary } from "./ui.tsx";

const RELEASE = "https://github.com/Notavone/optymo/releases/latest";
const KEY = "optymo-appli-plus-tard";

/**
 * Dans l'application seulement (`native` requis) : une version plus récente de la coque est publiée. Installée à la main, aucun store
 * ne le dit. Ses versions sont 1.<n>, n étant le numéro de l'étiquette app-<n> ; 1.0 date d'avant les releases.
 */
export default function AppUpdate() {
  const [mine, setMine] = useState<number | null>(null);
  const [until, setUntil] = useState(() => stored<number>(KEY) ?? 0);
  useEffect(() => { native!.app?.getInfo().then(({ version }) => setMine(Number(version.split(".")[1])), () => {}); }, []);
  const { data } = usePoll<{ latest: number | null }>(mine === null ? null : "/api/app", 3600_000);
  if (mine === null || !data?.latest || data.latest <= mine || Date.now() < until) return null;
  const later = () => {
    const tomorrow = Date.now() + 24 * 3600_000;
    store(KEY, tomorrow);
    setUntil(tomorrow);
  };
  return (
    <div className="flex items-center gap-2 border-t border-trait bg-surface py-1 pr-2 pl-4">
      <p className="flex-1">
        <strong>Nouvelle version de l'application.</strong>{" "}
        {native!.ios ? "À installer depuis votre ordinateur, avec Sideloadly."
          // La clé de signature a changé avec la première release : Android refuse de remplacer une 1.0.
          : mine === 0 ? "Téléchargez-la, désinstallez celle-ci, puis ouvrez le fichier."
          : "Téléchargez-la, puis ouvrez le fichier pour l'installer."}
      </p>
      <a href={native!.ios ? RELEASE : `${RELEASE}/download/Optymouais.apk`} target="_blank" rel="noreferrer" className={primary}>{native!.ios ? "Voir" : "Télécharger"}</a>
      <button type="button" aria-label="Me le rappeler demain" onClick={later} className="grid size-11 shrink-0 place-items-center rounded-md hover:bg-azur-50"><Icon name="close" /></button>
    </div>
  );
}
