import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { type BikeForecast, type BikeStation, time, usePoll } from "./api.ts";
import { bikeLevel } from "./ui.tsx";

const FILL = { unknown: "bg-ardoise", empty: "bg-vide", low: "bg-peu", ok: "bg-bien" };
const LEVEL_TEXT = { unknown: "Pas encore de relevé", empty: "Station vide", low: "Bientôt vide", ok: "" };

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

/** État, prévision et habitudes d'une station. Partagé par la carte et la page Vélos. */
export default function StationDetail({ s }: { s: BikeStation }) {
  const { data, error } = usePoll<BikeForecast>(`/api/bikes/${encodeURIComponent(s.code)}/forecast`, 60_000);
  const level = bikeLevel(s);
  const profile = (data?.profile ?? []).map((p) => ({ h: `${new Date(p.at).getHours()} h`, v: p.available }));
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
      {data && data.forecasts.length > 0 && (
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
          <h3 className="text-lg">D'habitude, heure par heure</h3>
          <p className="mb-2 text-sm text-ardoise">Vélos disponibles sur les 24 prochaines heures, d'après l'historique.</p>
          {profile.some((p) => p.v !== null)
            ? (
              <ResponsiveContainer width="100%" height={150}>
                <AreaChart data={profile} margin={{ top: 6, right: 6, bottom: 0, left: 0 }}>
                  <CartesianGrid vertical={false} stroke="var(--color-trait)" />
                  <XAxis dataKey="h" interval={5} tickLine={false} axisLine={{ stroke: "#b7c1d0" }} tick={{ fontSize: 13, fill: "var(--color-ardoise)" }} />
                  <YAxis width={28} allowDecimals={false} tickLine={false} axisLine={false} tick={{ fontSize: 13, fill: "var(--color-ardoise)" }} />
                  <Tooltip formatter={(v) => [bikes(Math.round(Number(v))), "D'habitude"]} separator=" : " />
                  <Area dataKey="v" type="monotone" stroke="var(--color-azur-600)" strokeWidth={2} fill="var(--color-azur-600)" fillOpacity={0.1} isAnimationActive={false} />
                </AreaChart>
              </ResponsiveContainer>
            )
            : <p className="text-ardoise">Pas encore assez d'historique pour cette station.</p>}
        </section>
      )}
    </div>
  );
}
