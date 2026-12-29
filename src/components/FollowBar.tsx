import { nextStep } from "../../shared/trips.ts";
import { time, useNow } from "../lib/api.ts";
import { type Followed, unfollow } from "../lib/followed.ts";
import { href } from "../lib/route.ts";
import { dayOf, useTrips } from "../lib/trips.ts";
import { Icon } from "./ui.tsx";

/** Rappel du trajet suivi, sur les autres pages : la prochaine étape, et le lien pour y revenir. */
export default function FollowBar({ followed }: { followed: Followed }) {
  const { from, to, trip } = useTrips(followed.parts);
  const now = useNow();
  if (!from || !to) return null; // Maison ou Travail, sans le compte
  const { start, end } = trip ?? followed; // sans réponse encore : les dernières heures connues
  const step = trip && nextStep(trip, now);
  const [state, when] = now < Date.parse(start) ? ["à venir", `départ ${[dayOf(start), time(start)].filter(Boolean).join(" ")}`]
    : now < Date.parse(end) ? ["en cours", `arrivée ${time(end)}`] : ["terminé", `arrivée ${time(end)}`];
  return (
    <section aria-label="Trajet suivi" className="flex items-center gap-2 border-t border-trait bg-surface py-1 pr-2">
      <a href={href("carte", "trajet", ...followed.parts)} title="Revenir au trajet" className="flex min-h-11 min-w-0 flex-1 items-center gap-3 pl-4 -outline-offset-2 hover:bg-azur-50">
        <Icon name="lieu" className="size-5 text-azur-700" />
        <span className="min-w-0 leading-tight">
          <span className="block truncate font-semibold">Trajet {state} : {to.nom}, {when}</span>
          {step && <span className="block truncate text-sm text-ardoise"><span className="tabular-nums">{time(step.at)}</span> : {step.text}</span>}
        </span>
      </a>
      <button type="button" aria-label="Arrêter le suivi du trajet" title="Arrêter le suivi" onClick={unfollow} className="grid size-11 shrink-0 place-items-center rounded-md hover:bg-azur-50"><Icon name="close" /></button>
    </section>
  );
}
