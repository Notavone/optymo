import { useState } from "react";
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { daySummary, freeDocks, lasting, nearest } from "../../shared/bikes.ts";
import { type BikeForecast, type BikeStation, dateTime, time, useNow, usePoll } from "../lib/api.ts";
import { readAt } from "../lib/bikes.ts";
import StationProblems, { ProblemNotice } from "./StationProblems.tsx";
import { toggleClass } from "./TripSearch.tsx";
import BikeAlert from "./BikeAlert.tsx";
import { placeKey } from "../lib/places.ts";
import { href } from "../lib/route.ts";
import { bikeLevel, bikesText as bikes, docksText, Icon, Neighbour, OPTYMO_TEL, secondary, textLink } from "./ui.tsx";

const FILL = { unknown: "bg-ardoise", empty: "bg-vide", low: "bg-peu", ok: "bg-bien" };
const LEVEL_TEXT = { unknown: "Pas de relevé récent", empty: "Station vide", low: "Peu de vélos", ok: "" };

/** Une case par place annoncée : pleine s'il y a un vélo. */
export function Docks({ s, className = "h-3" }: { s: BikeStation; className?: string }) {
  if (s.available === null || !s.capacity) return null;
  return (
    <span className={`flex gap-0.5 ${className}`} role="img" aria-label={`${s.available} vélos pour ${s.capacity} places`}>
      {Array.from({ length: Math.max(s.capacity, s.available) }, (_, i) => (
        <span key={i} className={`max-w-4 flex-1 rounded-[2px] ${i < s.available! ? FILL[bikeLevel(s)] : "bg-trait"}`} />
      ))}
    </span>
  );
}

/** « 9 chances », sans jamais promettre 10 sur 10. */
function chances(p: number) {
  const n = Math.round(p * 10);
  return n > 9 ? "plus de 9 chances" : `${n} chance${n > 1 ? "s" : ""}`;
}

const DAY = 24 * 3600_000;

/** Relevés réels puis habitudes, sur un même axe de temps (ms). */
function chartPoints(d: BikeForecast) {
  const points: { t: number; real?: number | null; usual?: number | null }[] = [];
  let last = Infinity;
  for (const r of d.history) {
    const t = Date.parse(r.at);
    if (t - last > 10 * 60_000) points.push({ t: last + 1, real: null }); // trou de collecte : coupe la courbe
    points.push({ t, real: r.available });
    last = t;
  }
  for (const p of d.profile) points.push({ t: Date.parse(p.at) + 30 * 60_000, usual: p.available }); // milieu de l'heure
  return points;
}

/** « entre 0 et 6 vélos, vide pendant 1 h 10 » */
function daySentence(history: BikeForecast["history"]) {
  const d = daySummary(history);
  if (!d) return null;
  return `${d.min === d.max ? `toujours ${bikes(d.min)}` : `entre ${d.min} et ${bikes(d.max)}`}${d.emptyMs && d.max ? `, vide pendant ${lasting(d.emptyMs)}` : ""}`;
}

const ENOUGH = 2; // vélos : avec un seul, la station est vide une fois sur dix une heure plus tard

/** La station la plus proche où prendre un vélo s'il n'en reste presque plus ici, ou en rendre un s'il n'y a plus de place. */
function Other({ s, all, to }: { s: BikeStation; all: BikeStation[]; to: (code: string) => string }) {
  if (s.available === null) return null;
  const others = all.filter((x) => x.code !== s.code);
  const [take] = s.available < ENOUGH ? nearest(others, s, (x) => (x.available ?? 0) >= ENOUGH) : [];
  const [give] = freeDocks(s) === 0 ? nearest(others, s, (x) => (freeDocks(x) ?? 0) > 0) : [];
  const link = (title: string, x: { s: BikeStation; m: number }, info: string) => (
    <section>
      <h3 className="mb-2 text-lg">{title}</h3>
      <Neighbour icon="velos" to={to(x.s.code)} name={x.s.nom} m={x.m} info={info} />
    </section>
  );
  return (
    <>
      {take && link("D'autres vélos près d'ici", take, bikes(take.s.available!))}
      {give && link("Une place près d'ici", give, docksText(give.s).replace(/ annoncées?$/, ""))}
    </>
  );
}

/** Minuits des 7 derniers jours, à l'heure de l'appareil. */
const midnights = (now: number) => Array.from({ length: 7 }, (_, i) => new Date(now).setHours(0, 0, 0, 0) - i * DAY)
  .map((t) => new Date(t + DAY / 2).setHours(0, 0, 0, 0)).reverse(); // midi d'abord : un jour de 23 ou 25 h ne décale rien

/** Courbe de la station : hier et demain, ou la semaine passée. */
function History({ s, data, now }: { s: BikeStation; data: BikeForecast; now: number }) {
  const [week, setWeek] = useState(false);
  const past = usePoll<{ at: number; available: number | null }[]>(week ? `/api/bikes/${encodeURIComponent(s.code)}/history` : null, 600_000);
  const points: { t: number; real?: number | null; usual?: number | null }[] = week ? (past.data ?? []).map((r) => ({ t: r.at, real: r.available })) : chartPoints(data);
  const day = daySentence(data.history);
  const ticks = week ? midnights(now) : data.profile.flatMap((p) => [Date.parse(p.at) - DAY, Date.parse(p.at)])
    .filter((t) => new Date(t).getHours() % 6 === 0).sort((a, b) => a - b);
  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-lg">{week ? "Ces 7 derniers jours" : "Hier, aujourd'hui, demain"}</h3>
        <div role="group" aria-label="Durée affichée" className="grid grid-cols-2 gap-2">
          <button type="button" aria-pressed={!week} className={toggleClass} onClick={() => setWeek(false)}>24 h</button>
          <button type="button" aria-pressed={week} className={toggleClass} onClick={() => setWeek(true)}>7 jours</button>
        </div>
      </div>
      <p className="my-2 text-sm text-ardoise">
        {week ? "Vélos relevés. Un blanc : pas de relevé à ce moment-là."
          : `Trait plein : vélos relevés ces dernières 24 h. ${data.profile.some((p) => p.available !== null) ? "Pointillés : nombre habituel pour les 24 h à venir." : "Pas encore assez de jours observés pour montrer les habitudes."}`}
      </p>
      {!week && day && <p className="mb-2 text-sm">Ces 24 dernières heures : {day}.</p>}
      {points.some((p) => p.real != null || p.usual != null)
        ? (
          <ResponsiveContainer width="100%" height={180}>
            <LineChart data={points} margin={{ top: 18, right: 6, bottom: 0, left: 0 }}>
              <CartesianGrid vertical={false} stroke="var(--color-trait)" />
              <XAxis
                dataKey="t" type="number" domain={week ? [now - 7 * DAY, now] : [now - DAY, now + DAY]} allowDataOverflow ticks={ticks}
                tickFormatter={(t) => week ? new Date(t).toLocaleDateString("fr-FR", { weekday: "short" }) : `${new Date(t).getHours()} h`}
                tickLine={week} axisLine={{ stroke: "var(--color-axe)" }} tick={{ fontSize: 13, fill: "var(--color-ardoise)" }}
              />
              <YAxis width={28} allowDecimals={false} tickLine={false} axisLine={false} tick={{ fontSize: 13, fill: "var(--color-ardoise)" }} />
              <Tooltip
                labelFormatter={(t) => dateTime(new Date(Number(t)).toISOString())}
                formatter={(v, name) => [bikes(Math.round(Number(v))), name]} separator=" : "
              />
              {week ? ticks.map((t) => <ReferenceLine key={t} x={t} stroke="var(--color-trait)" />)
                : <ReferenceLine x={now} stroke="var(--color-ardoise)" label={{ value: "maintenant", position: "top", fontSize: 13, fill: "var(--color-ardoise)" }} />}
              {s.capacity && (
                <ReferenceLine y={s.capacity} ifOverflow="extendDomain" stroke="var(--color-axe)" strokeDasharray="2 3"
                  label={{ value: "places annoncées", position: "insideBottomRight", fontSize: 13, fill: "var(--color-ardoise)" }} />
              )}
              <Line dataKey="real" name="Relevé" type="stepAfter" stroke="var(--color-courbe)" strokeWidth={2} dot={false} isAnimationActive={false} />
              {!week && <Line dataKey="usual" name="D'habitude" type="monotone" stroke="var(--color-courbe)" strokeWidth={2} strokeDasharray="4 4" dot={false} isAnimationActive={false} />}
            </LineChart>
          </ResponsiveContainer>
        )
        : (
          <p className="text-ardoise" role="status">
            {!week || past.data ? "Pas encore assez d'historique pour cette station." : past.error ? "Historique indisponible. Réessayez plus tard." : "Chargement…"}
          </p>
        )}
    </section>
  );
}

/** À la place de la fiche quand le serveur ne répond pas : le dernier nombre reçu, sans couleur ni prévision. */
export function OfflineStation({ s }: { s: BikeStation }) {
  return (
    <div className="space-y-3">
      <p role="status" className="rounded-md bg-or/20 px-3 py-2">
        <b>Hors connexion.</b> Le nombre actuel de vélos n'est pas disponible : le réseau est coupé ou le serveur ne répond pas. Il reviendra de lui-même.
      </p>
      <p>
        {s.available === null || !s.updated_at ? "Nous n'avons pas de nombre récent pour cette station."
          : <>Dernier nombre reçu : <b className="font-semibold">{bikes(s.available)}</b> à {readAt(s.updated_at)}. Il a pu changer depuis.</>}
      </p>
      <p>Par téléphone, Optymo : <a className={textLink} href={OPTYMO_TEL.href}>{OPTYMO_TEL.text}</a>.</p>
    </div>
  );
}

/** État, prévision et habitudes d'une station. Partagé par la carte et la page Vélos. `to` : le lien d'une autre station. */
export default function StationDetail({ s, all, to }: { s: BikeStation; all: BikeStation[]; to: (code: string) => string }) {
  const { data, error, reload } = usePoll<BikeForecast>(`/api/bikes/${encodeURIComponent(s.code)}/forecast`, 60_000);
  const level = bikeLevel(s);
  const now = useNow(60_000);
  const free = freeDocks(s) ?? 0;
  return (
    <div className="space-y-5">
      <div>
        {s.available === null ? <p className="text-ardoise">{LEVEL_TEXT.unknown}</p> : (
          <>
            <p className="flex flex-wrap items-baseline gap-x-5">
              <span className="font-display text-4xl font-bold">{bikes(s.available)}</span>
              <span className="text-ardoise">
                {free} place{free > 1 ? "s" : ""} libre{free > 1 ? "s" : ""} sur {s.capacity} annoncées
              </span>
            </p>
            <Docks s={s} className="mt-3 h-6" />
            <p className="mt-2 text-sm text-ardoise">
              {LEVEL_TEXT[level] && <b className="font-semibold text-encre">{LEVEL_TEXT[level]}{level === "empty" && data?.empty_since && `, dernier vélo il y a ${lasting(now - Date.parse(data.empty_since))}`}. </b>}
              {s.updated_at && `Relevé à ${time(s.updated_at)}.`}
            </p>
            {free === 0 && data?.over && <p className="mt-1 text-sm text-ardoise">Plus de place annoncée, mais d'autres vélos s'y accrochent parfois.</p>}
          </>
        )}
      </div>

      {data && <ProblemNotice problems={data.problems} />}
      <Other s={s} all={all} to={to} />
      <BikeAlert s={s} emptySince={data?.empty_since ?? null} />

      {error && <p className="text-vide" role="alert">Prévision indisponible. Nouvel essai dans une minute.</p>}
      {!data && !error && <p className="text-ardoise" role="status">Calcul de la prévision…</p>}
      {data?.chance != null && data.served === "now" && (
        <p>Dans 1 h : <b className="font-semibold">{chances(data.chance)} sur 10</b> qu'il reste un vélo.</p>
      )}
      {data && data.served !== "now" && data.forecasts.length > 0 && (
        <section>
          <h3 className="mb-2 text-lg">Vélos prévus</h3>
          <dl className="grid grid-cols-3 gap-2">
            {data.forecasts.map((f) => (
              <div key={f.minutes} className="flex flex-col-reverse rounded-md bg-brume px-3 py-2">
                <dt className="text-sm text-ardoise">dans {f.minutes === 60 ? "1 h" : `${f.minutes} min`}</dt>
                <dd className="font-display text-2xl font-bold">{Math.round(f.available)}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {data && <History s={s} data={data} now={now} />}
      <div className="flex flex-wrap gap-2">
        <a className={secondary} href={href("carte", "trajet", placeKey({ nom: s.nom, at: { lat: s.lat, lng: s.lng } }), "?")}><Icon name="itineraire" />Partir d'ici</a>
        <a className={secondary} href={href("velos", "signaler")}>Vérifier ou signaler un vélo</a>
      </div>
      <StationProblems code={s.code} empty={s.available === 0} reload={reload} />
    </div>
  );
}
