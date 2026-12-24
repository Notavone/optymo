import { useEffect, useRef, useState } from "react";
import { Icon, primary, secondary } from "./ui.tsx";

/**
 * Partage du trajet ouvert : la feuille de partage de l'appareil, sinon la copie du lien, sinon le lien à copier à la main.
 * `personal` : ce dont le lien révèle l'emplacement (« de votre domicile »), annoncé d'abord.
 */
export default function ShareTrip({ url, text, personal }: { url: string; text: string; personal: string[] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [manual, setManual] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 4000);
    return () => clearTimeout(id);
  }, [copied]);
  const send = async () => {
    dialog.current?.close();
    try {
      if (navigator.share) return await navigator.share({ title: "Trajet Optymouais", text, url });
    } catch (e) {
      if ((e as Error).name === "AbortError") return; // feuille refermée sans partager
    }
    try {
      await navigator.clipboard.writeText(url); // absent hors HTTPS
      setCopied(true);
    } catch {
      setManual(true);
      dialog.current?.showModal();
    }
  };
  const start = () => {
    setManual(false);
    if (personal.length) dialog.current?.showModal();
    else send();
  };
  return (
    <>
      <span role="status" className="text-sm font-semibold text-bien">{copied && "Lien copié"}</span>
      <button type="button" aria-label="Partager ce trajet" title="Partager ce trajet" onClick={start}
        className="grid size-11 shrink-0 place-items-center rounded-md hover:bg-azur-50">
        <Icon name="partager" />
      </button>
      <dialog ref={dialog} aria-labelledby="partage" className="m-auto w-[min(24rem,calc(100%-2rem))] rounded-lg bg-surface p-4 text-encre shadow-flottant backdrop:bg-ombre">
        <h3 id="partage" className="text-xl">{manual ? "Copiez ce lien" : "Partager ce trajet ?"}</h3>
        {manual ? (
          <>
            <p className="my-3">La copie automatique n'a pas marché. Sélectionnez le lien pour le copier.</p>
            <input readOnly aria-label="Lien du trajet" value={url} onFocus={(e) => e.target.select()}
              className="h-11 w-full rounded-md border border-trait bg-surface px-3" />
          </>
        ) : (
          <p className="my-3">
            Le lien contient l'emplacement exact {new Intl.ListFormat("fr").format(personal)}. Toute personne qui le reçoit pourra le voir.
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className={secondary} onClick={() => dialog.current?.close()}>{manual ? "Fermer" : "Annuler"}</button>
          {!manual && <button type="button" className={primary} onClick={send}>Partager</button>}
        </div>
      </dialog>
    </>
  );
}
