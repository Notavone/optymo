import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { type BikeForecast, type BikeStation, dateTime, time, useNow, usePoll } from "../lib/api.ts";
import { bikeLevel } from "./ui.tsx";

const FILL = { unknown: "bg-ardoise", empty: "bg-vide", low: "bg-peu", ok: "bg-bien" };
const LEVEL_TEXT = { unknown: "Pas de relevé récent", empty: "Station vide", low: "Bientôt vide", ok: "" };

/** Une case par borne : pleine s'il y a un vélo. */
export function Docks({ s, className = "h-3" }: { s: BikeStation; className?: string }) {
  if (s.available === null || !s.capacity) return null;
  return (
    <span className={`flex gap-0.5 ${className}`} role="img" aria-label={`${s.available} vélos pour ${s.capacity} bornes`}>
      {Array.from({ length: Math.max(s.capacity, s.available) }, (_, i) => (
        <span key={i} className={`max-w-4 flex-1 rounded-[2px] ${i < s.available! ? FILL[bikeLevel(s)] : "bg-trait"}`} />
      ))}
    </span>
  );
}

const bikes = (n: number) => `${n} vélo${n > 1 ? "s" : ""}`;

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
  for (const p of d.profile) points.push({ t: Date.parse(p.at), usual: p.available });
  return points;
}

/** État, prévision et habitudes d'une station. Partagé par la carte et la page Vélos. */
export default function StationDetail({ s }: { s: BikeStation }) {
  const { data, error } = usePoll<BikeForecast>(`/api/bikes/${encodeURIComponent(s.code)}/forecast`, 60_000);
  const level = bikeLevel(s);
  const now = useNow(60_000);
  const points = data ? chartPoints(data) : [];
  const ticks = (data?.profile ?? []).flatMap((p) => [Date.parse(p.at) - DAY, Date.parse(p.at)])
    .filter((t) => new Date(t).getHours() % 6 === 0).sort((a, b) => a - b);
  return (
    <div className="space-y-5">
      <div>
        {s.available === null ? <p className="text-ardoise">{LEVEL_TEXT.unknown}</p> : (
          <>
            <p className="flex flex-wrap items-baseline gap-x-5">
              <span className="font-display text-4xl font-bold">{bikes(s.available)}</span>
              <span className="text-ardoise">
                {Math.max(0, (s.capacity ?? 0) - s.available)} places libres sur {s.capacity}
              </span>
            </p>
            <Docks s={s} className="mt-3 h-6" />
            <p className="mt-2 text-sm text-ardoise">
              {LEVEL_TEXT[level] && <b className="font-semibold text-encre">{LEVEL_TEXT[level]}. </b>}
              {s.updated_at && `Relevé à ${time(s.updated_at)}.`}
            </p>
          </>
        )}
      </div>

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
      {data && (
        <section>
          <h3 className="text-lg">Hier, aujourd'hui, demain</h3>
          <p className="mb-2 text-sm text-ardoise">Trait plein : vélos relevés ces dernières 24 h. Pointillés : nombre habituel pour les 24 h à venir.</p>
          {points.some((p) => p.real != null || p.usual != null)
            ? (
              <ResponsiveContainer width="100%" height={180}>
                <LineChart data={points} margin={{ top: 18, right: 6, bottom: 0, left: 0 }}>
                  <CartesianGrid vertical={false} stroke="var(--color-trait)" />
                  <XAxis
                    dataKey="t" type="number" domain={[now - DAY, now + DAY]} allowDataOverflow ticks={ticks}
                    tickFormatter={(t) => `${new Date(t).getHours()} h`} tickLine={false} axisLine={{ stroke: "var(--color-axe)" }}
                    tick={{ fontSize: 13, fill: "var(--color-ardoise)" }}
                  />
                  <YAxis width={28} allowDecimals={false} tickLine={false} axisLine={false} tick={{ fontSize: 13, fill: "var(--color-ardoise)" }} />
                  <Tooltip
                    labelFormatter={(t) => dateTime(new Date(Number(t)).toISOString())}
                    formatter={(v, name) => [bikes(Math.round(Number(v))), name]} separator=" : "
                  />
                  <ReferenceLine x={now} stroke="var(--color-ardoise)" label={{ value: "maintenant", position: "top", fontSize: 13, fill: "var(--color-ardoise)" }} />
                  <Line dataKey="real" name="Relevé" type="stepAfter" stroke="var(--color-courbe)" strokeWidth={2} dot={false} isAnimationActive={false} />
                  <Line dataKey="usual" name="D'habitude" type="monotone" stroke="var(--color-courbe)" strokeWidth={2} strokeDasharray="4 4" dot={false} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            )
            : <p className="text-ardoise">Pas encore assez d'historique pour cette station.</p>}
        </section>
      )}
    </div>
  );
}
