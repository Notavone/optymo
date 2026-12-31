import { useState } from "react";
import type { BusLeg } from "../../shared/trips.ts";
import { HttpError, type Line, type Next, nextUrl, type Place, postJson, useNow, usePoll } from "../lib/api.ts";
import { minutesTo } from "../lib/arrivals.ts";
import { awaitReport } from "../lib/game.ts";
import { useShownAlong } from "./BusMarker.tsx";
import { secondary } from "./ui.tsx";

/** Signalement d'un bus à un arrêt : le serveur corrige aussitôt sa place (server/reports.ts). `sent` : le dernier enregistré. */
function useReport(pupitre: string, ligne: string, reload: () => void) {
  const [sent, setSent] = useState<{ code: string; present: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async (code: string, present: boolean) => {
    setBusy(true);
    setError("");
    try {
      const { id } = await postJson<{ id?: number | null }>(`/api/stops/${encodeURIComponent(code)}/reports`, { pupitre, present });
      if (id) awaitReport(id, ligne);
      setSent({ code, present });
      reload();
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 0;
      setError(status === 409 ? "Ce bus n'est pas attendu ici pour l'instant." : status === 429 ? "Trop de signalements. Réessayez dans 15 min." : "Signalement non envoyé. Réessayez.");
    } finally {
      setBusy(false);
    }
  };
  return { sent, busy, error, send };
}

const Answer = ({ error, thanks }: { error: string; thanks: boolean }) =>
  <span role="status" className="text-sm text-ardoise">{error || (thanks && "Merci, c'est pris en compte. Le GPS vérifie.")}</span>;

/** « Il est là » / « Il n'est pas là », à l'arrêt `code` où ce bus est attendu dans `min` minutes. */
export function StopReport({ code, pupitre, ligne, min, reload }: { code: string; pupitre: string; ligne: string; min: number; reload: () => void }) {
  const { sent, busy, error, send } = useReport(pupitre, ligne, reload);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {!sent?.present && <button type="button" className={secondary} disabled={busy} onClick={() => send(code, true)}>Il est là</button>}
      {!sent && min <= 1 && <button type="button" className={secondary} disabled={busy} onClick={() => send(code, false)}>Il n'est pas là</button>}
      <Answer error={error} thanks={sent !== null} />
    </div>
  );
}

/** Un bus suivi : son tracé, et le premier arrêt que le bus de la carte n'a pas encore passé, sans attendre le relevé GPS suivant. */
export function useBusNext(pupitre: string | null, lines: Line[]) {
  const poll = usePoll<Next>(pupitre && nextUrl(pupitre), 15_000);
  const line = lines.find((l) => l.shape_id === poll.data?.place?.shape_id);
  const along = useShownAlong()(pupitre ?? "", line?.shape_id ?? "");
  const next = poll.data?.ahead.find(({ rank }) => along === undefined || !(line!.stops[rank]?.along < along));
  return { ...poll, line, next };
}

/** « À quel arrêt est ce bus ? » : celui où il est attendu (`next`, son rang), celui d'avant s'il a pu y rester, et celui d'après. */
export function PlaceReport({ pupitre, line, place, next, reload }: { pupitre: string; line: Line; place: Place; next: number; reload: () => void }) {
  const { sent, busy, error, send } = useReport(pupitre, line.ligne, reload);
  const from = place.from ?? next; // absent : serveur pas encore redémarré
  const stops = line.stops.slice(Math.max(from, next - 1), next + 2);
  if (!stops.length) return null;
  return (
    <div role="group" aria-label="Signaler la place du bus" className="rounded-md bg-brume p-3">
      <p className="mb-2 font-semibold">Vous voyez ce bus, ou vous êtes dedans ? À quel arrêt est-il ?</p>
      <div className="flex flex-wrap items-center gap-2">
        {stops.filter((s) => s.code !== sent?.code).map((s) => (
          <button key={s.code} type="button" className={secondary} disabled={busy} onClick={() => send(s.code, true)}>{s.nom}</button>
        ))}
        <Answer error={error} thanks={stops.some((s) => s.code === sent?.code)} />
      </div>
    </div>
  );
}

const MIN = 60_000;
/** Sur l'étape en bus d'un trajet : l'usager attend ce bus à l'arrêt de montée, puis il est dedans. */
export function LegReport({ leg, lines }: { leg: BusLeg; lines: Line[] }) {
  const now = useNow();
  const start = Date.parse(leg.start);
  const near = now > start - 10 * MIN && now < Date.parse(leg.end) + 5 * MIN;
  const { data, line, next, reload } = useBusNext(near ? leg.pupitre : null, lines);
  if (!leg.pupitre || !line || !next) return null;
  const ahead = (code: string | null) => data!.ahead.find((s) => s.rank >= next.rank && s.stop.code === code);
  const on = leg.stops[0].code, off = leg.stops.at(-1)!.code;
  const board = ahead(on);
  if (on && board) {
    const min = board.model ? minutesTo(Date.parse(board.model.eta_at), now) : Infinity;
    return min <= 5 ? <div className="my-2"><StopReport code={on} pupitre={leg.pupitre} ligne={leg.ligne} min={min} reload={reload} /></div> : null;
  }
  // Pas l'heure de montée, recalculée chaque minute : le bus peut passer avant. Encore sur sa course d'avant, il n'a pas la descente devant lui.
  const riding = off ? ahead(off) : now >= start;
  return riding ? <div className="my-2"><PlaceReport pupitre={leg.pupitre} line={line} place={data!.place!} next={next.rank} reload={reload} /></div> : null;
}
