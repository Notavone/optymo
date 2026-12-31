import { dismiss, useNews } from "../lib/game.ts";
import { Icon } from "./ui.tsx";

/** Réponse du GPS à un signalement ou à un duel. Sur toutes les pages : leur bouton disparaît dès que le bus a passé l'arrêt. */
export default function News() {
  const news = useNews();
  return (
    <div role="status">
      {news.map((n) => (
        <div key={n.key} className="flex items-center gap-2 border-t border-trait bg-surface py-1 pr-2 pl-4">
          <Icon name={n.good ? "check" : "attention"} className={`size-5 ${n.good ? "text-bien" : "text-ardoise"}`} />
          <p className="flex-1">{n.text}</p>
          <button type="button" aria-label="Fermer" onClick={() => dismiss(n.key)} className="grid size-11 shrink-0 place-items-center rounded-md hover:bg-azur-50"><Icon name="close" /></button>
        </div>
      ))}
    </div>
  );
}
