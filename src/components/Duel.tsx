import { useState } from "react";
import { DUEL } from "../../shared/game.ts";
import { HttpError, type Line, time } from "../lib/api.ts";
import { type Arrival, minutesTo } from "../lib/arrivals.ts";
import { write } from "../lib/favorites.ts";
import { awaitDuel, gameChanged, useGame } from "../lib/game.ts";
import { primary, secondary } from "./ui.tsx";

/**
 * Pari sur l'heure de passage d'un bus à cet arrêt, contre nous et contre Optymo : le bus suivi (`bus`), sinon le premier que les
 * deux annoncent dans 3 à 20 min. Pas à son terminus, où son arrivée est rarement vue. Le serveur refait les prévisions et vérifie tout.
 */
export default function Duel({ code, rows, lines, bus, now }: { code: string; rows: Arrival[]; lines: Line[]; bus?: string; now: number }) {
  const { username, data: game } = useGame();
  const [chosen, setChosen] = useState<{ pupitre: string; minutes: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const wait = (r: Arrival) => minutesTo(r.eta!, now);
  const ends = (shape: string) => lines.find((l) => l.shape_id === shape)?.stops.at(-1)?.code === code;
  const fits = (r: Arrival) => r.ours && !r.ours.after && r.optymo?.eta_at && wait(r) >= DUEL.min && wait(r) <= DUEL.max && !ends(r.ours.shape_id);
  const row = chosen ? rows.find((r) => r.ours?.pupitre === chosen.pupitre && fits(r))
    : rows.find((r) => r.ours?.pupitre === bus && fits(r)) ?? rows.find(fits);
  const running = game?.duels.find((d) => d.won === null);
  if (!game) return null;
  if (running) {
    return <p className="rounded-md bg-brume px-3 py-2 text-sm" role="status">Duel en cours sur la ligne {running.ligne} : vous {time(running.guess_at)}, nous {time(running.model_at)}, Optymo {time(running.optymo_at)}.</p>;
  }
  if (chosen && !row) {
    return (
      <div className="rounded-md bg-brume p-3">
        <p>Ce bus est maintenant trop proche pour un duel.</p>
        <button type="button" className={`${secondary} mt-2`} onClick={() => setChosen(null)}>Fermer</button>
      </div>
    );
  }
  if (!row || game.duelsLeft + game.extraDuelsLeft === 0) return null;
  const fee = game.duelsLeft ? 0 : DUEL.fee, stake = DUEL.stake + fee;
  if (game.points < stake) return null;
  if (!chosen) {
    return (
      <button type="button" className={`${secondary} w-full`} onClick={() => { setError(""); setChosen({ pupitre: row.ours!.pupitre, minutes: wait(row) }); }}>
        Duel : à quelle heure passera le {row.ligne} ?
      </button>
    );
  }
  const { minutes } = chosen;
  const move = (by: number) => setChosen({ ...chosen, minutes: Math.min(60, Math.max(0, minutes + by)) });
  const send = () => {
    setBusy(true);
    setError("");
    write<{ id: number }>(username!, "/api/duels", { pupitre: chosen.pupitre, stop: code, minutes, stake }, "POST", ({ id }) => { awaitDuel(id, row.ligne); setChosen(null); })
      .catch((e) => setError(e instanceof HttpError && e.status === 422 ? "Duel impossible sur ce bus pour l'instant : il vient d'être signalé, ou sa prévision a changé." : "Duel non enregistré. Vérifiez votre connexion, puis réessayez."))
      .finally(() => { setBusy(false); gameChanged(); });
  };
  const step = `${secondary} w-14 text-2xl`;
  return (
    <div role="group" aria-label="Duel" className="rounded-md bg-brume p-3">
      <p className="font-semibold">Ligne {row.ligne} vers {row.destination} : dans combien de minutes passera ce bus ?</p>
      <div className="mt-3 flex items-center gap-3">
        <button type="button" className={step} aria-label="Une minute de moins" onClick={() => move(-1)}>−</button>
        <p className="flex-1 text-center font-display text-3xl leading-none font-bold tabular-nums" aria-live="polite">
          {minutes} <span className="text-lg">min</span>
          <span className="mt-1 block font-sans text-sm font-normal text-ardoise">vers {time(new Date(now + minutes * 60_000).toISOString())}</span>
        </p>
        <button type="button" className={step} aria-label="Une minute de plus" onClick={() => move(1)}>+</button>
      </div>
      <p className="mt-3 text-sm text-ardoise">
        Nous : {wait(row)} min. Optymo : {minutesTo(Date.parse(row.optymo!.eta_at!), now)} min.
        Plus près que les deux : {DUEL.gain} points. Plus près qu'un seul : mise rendue{fee > 0 && `, sauf les ${fee} points de frais des duels au-delà de ${DUEL.perDay} par jour`}.
      </p>
      <div className="mt-3 flex gap-2">
        <button type="button" className={`${primary} flex-1`} disabled={busy} onClick={send}>Miser {stake} points</button>
        <button type="button" className={secondary} onClick={() => setChosen(null)}>Annuler</button>
      </div>
      {error && <p className="mt-2 text-sm text-vide" role="alert">{error}</p>}
    </div>
  );
}
