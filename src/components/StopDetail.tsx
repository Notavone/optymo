import { useState } from "react";
import { hasPassed } from "../../shared/busTrack.ts";
import { isSubStop } from "../../shared/types.ts";
import { type Arrival, type Arrivals, minutesTo } from "../lib/arrivals.ts";
import { HttpError, type Line, type Next, nextUrl, postJson, time, useNow, usePoll } from "../lib/api.ts";
import { useShownAlong } from "./BusMarker.tsx";
import { StopLine } from "./LineStops.tsx";
import OfflineStop, { PlannedStop } from "./OfflineStop.tsx";
import { href } from "../lib/route.ts";
import { type Colors, Icon, LineBadge, LiveMark, secondary, Updated } from "./ui.tsx";

const SPAN = 30; // minutes couvertes par la frise

/**
 * Frise d'approche : l'arrêt à gauche, chaque bus à la distance (en minutes) qui l'en sépare.
 * Deux bus trop proches pour tenir côte à côte montent d'un rang.
 */
function ApproachTrack({ rows, now, colors, code }: { rows: Arrival[]; now: number; colors: Colors; code: string }) {
  const lanes: number[] = [];
  const pins = rows.flatMap((r) => {
    if (r.eta === null || r.eta - now > SPAN * 60_000) return [];
    const min = Math.max(0, (r.eta - now) / 60_000);
    let lane = lanes.findIndex((last) => min - last >= 3);
    if (lane < 0) lane = lanes.length;
    lanes[lane] = min;
    return [{ r, min, lane }];
  });
  if (pins.length === 0) return null;
  return (
    <div className="pr-4 pl-3 select-none">
      <div className="relative" style={{ height: lanes.length * 32 + 14 }}>
        {pins.map(({ r, min, lane }) => (
          <div key={r.key} className="absolute bottom-0 -translate-x-1/2 transition-[left] duration-700"
            style={{ left: `${(min / SPAN) * 100}%`, zIndex: 10 - lane }}>
            <a href={r.ours ? href("carte", "arret", code, r.ours.pupitre) : undefined}
              title={`Ligne ${r.ligne} vers ${r.destination}, ${minutesTo(r.eta!, now)} min`} className="block rounded-full ring-2 ring-surface">
              <LineBadge ligne={r.ligne} colors={colors} className="size-7 text-sm" />
            </a>
            <span className="mx-auto block w-0.5 bg-encre/30" style={{ height: 10 + lane * 32 }} />
          </div>
        ))}
      </div>
      <div className="relative h-1.5 rounded-full bg-encre">
        <span className="absolute -top-1 -left-1.5 size-3.5 rounded-full border-[3px] border-encre bg-surface" />
      </div>
      <div className="relative mt-1.5 h-5 text-sm text-ardoise tabular-nums" aria-hidden="true">
        <span className="absolute -left-2 font-semibold text-encre">Ici</span>
        {[10, 20, 30].map((m) => (
          <span key={m} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${(m / SPAN) * 100}%` }}>{m} min</span>
        ))}
      </div>
    </div>
  );
}

const optymoText = (raw: string) => raw.replace(/^A l'approche/i, "à l'approche");

/** `alone` : aucun bus n'a d'annonce Optymo, c'est dit une fois au-dessus de la liste. */
function Row({ r, now, colors, code, followed, alone }: { r: Arrival; now: number; colors: Colors; code: string; followed: boolean; alone: boolean }) {
  const min = r.eta === null ? null : minutesTo(r.eta, now);
  const source = !r.ours
    ? "Annonce Optymo, bus pas encore suivi"
    : r.optymo
    ? `Selon Optymo : ${optymoText(r.optymo.raw)}`
    : !alone && "Pas annoncé par Optymo";
  const body = (
    <>
      <LineBadge ligne={r.ligne} colors={colors} className="size-10 text-xl" />
      <span className="min-w-0 flex-1">
        <span className="block leading-tight font-semibold text-pretty">{r.destination}</span>
        <span className="block text-sm text-ardoise">
          {[source, r.ours?.from_optymo && "À l'arrêt pour l'instant", r.ours?.after && `Finit d'abord son trajet vers ${r.ours.after}`]
            .filter(Boolean).join(". ")}
        </span>
      </span>
      <span className="shrink-0 text-right">
        <span className="block font-display text-2xl leading-none font-bold whitespace-nowrap">
          {min === null ? r.optymo!.raw : min === 0 ? <span className="text-lg">À l'approche</span> : <>{min} <span className="text-base font-semibold">min</span></>}
        </span>
        {r.eta !== null && min !== 0 && <span className="text-sm text-ardoise tabular-nums">{time(new Date(r.eta).toISOString())}</span>}
        {r.ours && <LiveMark confidence={r.ours.confidence} className="ml-2" />}
      </span>
    </>
  );
  const box = "flex min-h-16 items-center gap-3 rounded-md px-3 py-2.5";
  if (!r.ours) return <div className={box}>{body}</div>;
  return (
    <a href={followed ? href("carte", "arret", code) : href("carte", "arret", code, r.ours.pupitre)}
      title={followed ? "Ne plus suivre ce bus" : "Suivre ce bus sur la carte"} aria-current={followed || undefined}
      className={`${box} ${followed ? "bg-or/20 ring-2 ring-or ring-inset" : "hover:bg-azur-50"}`}>
      {body}
    </a>
  );
}

/** « Il est là » / « Il n'est pas là », pour le bus attendu : le serveur corrige aussitôt sa place (server/reports.ts). */
function Report({ code, pupitre, min, reload }: { code: string; pupitre: string; min: number; reload: () => void }) {
  const [sent, setSent] = useState<boolean | null>(null); // dernière réponse enregistrée
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async (present: boolean) => {
    setBusy(true);
    setError("");
    try {
      await postJson(`/api/stops/${encodeURIComponent(code)}/reports`, { pupitre, present });
      setSent(present);
      reload();
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 0;
      setError(status === 409 ? "Ce bus n'est plus attendu ici pour l'instant." : status === 429 ? "Trop de signalements. Réessayez dans 15 min." : "Signalement non envoyé. Réessayez.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pb-2.5">
      {sent !== true && <button type="button" className={secondary} disabled={busy} onClick={() => send(true)}>Il est là</button>}
      {sent === null && min <= 1 && <button type="button" className={secondary} disabled={busy} onClick={() => send(false)}>Il n'est pas là</button>}
      <span role="status" className="text-sm text-ardoise">{error || (sent !== null && "Merci, c'est pris en compte.")}</span>
    </div>
  );
}

/** Prochains passages à un arrêt : la frise puis la liste. Partagé par la carte et la page Arrêts. */
export default function StopDetail({ code, accessible, arrivals, lines, colors, bus, onMap = false }: {
  code: string; accessible?: boolean | null; arrivals: Arrivals; lines: Line[]; colors: Colors; bus?: string; onMap?: boolean;
}) {
  const now = useNow();
  const shownAlong = useShownAlong();
  const { loading, optymoDown, oursDown, at, fetchedAt } = arrivals;
  // Un bus qui a passé l'arrêt sur la carte quitte la liste sans attendre le relevé GPS suivant. Pas dans `useArrivals` : la
  // carte ne dessinerait plus ce bus, sa place serait perdue et il reviendrait dans la liste.
  const rows = arrivals.rows.filter(({ ours }) => {
    if (!ours || ours.after) return true;
    const along = shownAlong(ours.pupitre, ours.shape_id);
    const line = lines.find((l) => l.shape_id === ours.shape_id);
    return along === undefined || !line || !hasPassed(line.stops, code, along);
  });
  const next = usePoll<Next>(bus ? nextUrl(bus) : null, 15_000);
  // Seul le bus attendu se signale : le premier suivi de sa ligne et destination, dans 5 min au plus (mêmes règles au serveur).
  const reportable = (r: Arrival) =>
    !onMap && r.ours && !r.ours.after && minutesTo(r.eta!, now) <= 5 &&
    rows.find((x) => x.ours && !x.ours.after && x.ligne === r.ligne && x.ours.course === r.ours!.course) === r;
  const alone = arrivals.rows.every((r) => !r.optymo); // page d'Optymo vide (la gare, chaque jour vers 12 h 20) ou injoignable
  const searching = loading && rows.length === 0;
  const access = accessible !== undefined && (
    <p className="flex items-start gap-1.5 text-sm text-ardoise">
      <Icon name="fauteuil" />
      {accessible ? "Accessible en fauteuil" : accessible === false ? "Non accessible en fauteuil" : "Accès en fauteuil inconnu"} (horaires officiels d'Optymo)
    </p>
  );
  if (arrivals.offline) return <div className="space-y-4"><OfflineStop key={code} code={code} colors={colors} />{access}</div>;
  return (
    <div className="space-y-4">
      <Updated at={at} />
      {access}
      <StopLine code={code} lines={lines} colors={colors} onMap={onMap} bus={bus} place={next.data?.place ?? null}
        coming={rows.find((r) => r.ours)?.ours?.shape_id} ready={!loading && (!bus || next.data !== null || next.error !== null)} />
      {searching && <p className="py-6 text-ardoise" role="status">Recherche des prochains bus…</p>}
      {(optymoDown || oursDown) && (
        <p className="rounded-md bg-or/20 px-3 py-2 text-sm" role="alert">
          {optymoDown
            ? "Le site d'Optymo ne répond pas : seuls les bus suivis par GPS sont affichés."
            : "Notre estimation est indisponible : seules les annonces d'Optymo sont affichées."}
        </p>
      )}
      {alone && rows.length > 0 && fetchedAt && !optymoDown && (
        <p className="rounded-md bg-azur-50 px-3 py-2 text-sm">
          Optymo n'affiche aucun bus à cet arrêt en ce moment. Heures calculées d'après le GPS.
        </p>
      )}
      {isSubStop(code) && rows.length > 0 && (
        <p className="rounded-md bg-azur-50 px-3 py-2 text-sm">
          Arrêt suburbain : Optymo n'y annonce pas de temps d'attente. Heures calculées d'après le GPS des bus en route.
        </p>
      )}
      {rows.length === 0 && !searching && (
        <>
          <p className="rounded-md bg-or/20 px-3 py-2" role="status">
            <b>Aucun bus en direct vers cet arrêt pour le moment.</b> Voici les horaires prévus, sans garantie que ces bus roulent.
          </p>
          <PlannedStop key={code} code={code} colors={colors} />
        </>
      )}
      {rows.length > 0 && (
        <>
          {/* Sur la carte d'un téléphone, la place va à la liste : les bus se voient déjà derrière. */}
          <div className={onMap ? "max-md:hidden" : ""}><ApproachTrack rows={rows} now={now} colors={colors} code={code} /></div>
          <ul className="-mx-3 divide-y divide-trait">
            {rows.map((r) => (
              <li key={r.key} className="py-0.5">
                <Row r={r} now={now} colors={colors} code={code} alone={alone} followed={bus !== undefined && r.ours?.pupitre === bus} />
                {reportable(r) && <Report code={code} pupitre={r.ours!.pupitre} min={minutesTo(r.eta!, now)} reload={arrivals.reload} />}
              </li>
            ))}
          </ul>
          {rows.some((r) => r.ours) && (
            <p className="text-sm text-ardoise">
              <LiveMark /> Heure prévue par nous d'après le GPS du bus. Le pourcentage est la part de ces prévisions justes à 2 min près pour une même attente ; il manque quand nous ne l'avons pas mesuré.
            </p>
          )}
        </>
      )}
      {fetchedAt && <p className="text-sm text-ardoise">Annonces d'Optymo relevées à {time(fetchedAt)}.</p>}
    </div>
  );
}
