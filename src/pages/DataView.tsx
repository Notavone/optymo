import { type ReactNode, useState } from "react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { type Backtest, type BacktestRow, type BikeRowStats, type BikeServed, dateTime, type Group, type Punctuality, type Stats, type Summary, usePoll } from "../lib/api.ts";
import { card, Icon, textLink } from "../components/ui.tsx";
import { lasting } from "../../shared/bikes.ts";
import { VERSIONS } from "../../shared/versions.ts";

const fmt = (n: number) => n.toLocaleString("fr-FR", { maximumFractionDigits: 1 });
const signed = (n: number) => (Math.abs(n) < 0.05 ? "0" : `${n > 0 ? "+" : ""}${fmt(n)}`);
// Optymo, la référence, en gris ; nos modèles en couleur (bleu, orange et magenta, distincts aussi pour les daltoniens).
const OPTYMO = "#8d99ab";
const OURS = "var(--color-courbe)";
const ML = "#e8742c";
const NN = "#cc3f8f";
type SeriesKey = "optymo" | "ours" | "ml" | "nn";
type Series = { key: SeriesKey; label: string; color: string };
const SERIES: Series[] = [
  { key: "optymo", label: "Optymo", color: OPTYMO },
  { key: "ours", label: "Optymouais", color: OURS },
  { key: "ml", label: "Optymouais ML", color: ML },
  { key: "nn", label: "Optymouais neurones", color: NN },
];

type Metric = "median" | "p90" | "bias" | "within2" | "early";
const METRICS: { key: Metric; label: string; help: string; better: string }[] = [
  { key: "median", label: "Erreur habituelle", help: "Une prévision sur deux se trompe de moins que ça.", better: "Plus c'est bas, mieux c'est." },
  { key: "p90", label: "Erreur dans 9 cas sur 10", help: "Neuf prévisions sur dix se trompent de moins que ça : le pire cas courant.", better: "Plus c'est bas, mieux c'est." },
  { key: "within2", label: "Fiables à 2 min près", help: "Part des prévisions qui se trompent de 2 min au plus.", better: "Plus c'est haut, mieux c'est." },
  { key: "early", label: "Bus ratés", help: "Part des bus passés plus d'une minute avant l'heure prévue : en s'y fiant, on les rate.", better: "Plus c'est bas, mieux c'est." },
  { key: "bias", label: "Biais", help: "Écart moyen avec son signe. Positif : le bus passe plus tard que prévu. Négatif : plus tôt.", better: "Plus c'est proche de zéro, mieux c'est." },
];
const metricOf = (m: Metric) => METRICS.find((x) => x.key === m)!;
const unit = (m: Metric) => (m === "within2" || m === "early" ? "%" : "min");
const show = (v: number, m: Metric) => `${m === "bias" ? signed(v) : fmt(v)} ${unit(m)}`;
// Plus petit = meilleur, sauf la part de prévisions fiables ; pour le biais, c'est l'écart à zéro qui compte. Arrondi comme affiché : pas de vainqueur à égalité visible.
const score = (s: Summary, m: Metric) => (s ? (m === "within2" ? -1 : 1) * Math.abs(Math.round(s[m] * 10)) : Infinity);

type Row = { key: string; optymo: Summary; ours: Summary; ml: Summary; nn: Summary };
/** La série gagnante d'une ligne pour une métrique : strictement meilleure que les autres, et pas seule en lice. */
const winner = (r: Row, m: Metric, series: Series[]) => {
  const s = series.map((x) => score(r[x.key], m));
  const best = Math.min(...s);
  return s.filter((v) => v < Infinity).length > 1 && s.filter((v) => v === best).length === 1 ? series[s.indexOf(best)].key : null;
};

/** Associe les groupes Optymo et Optymouais de même clé (délai, heure, ligne). */
function merge(optymo: Group[] = [], ours: BacktestRow[] = []): Row[] {
  const keys = [...new Set([...optymo.map((g) => g.key), ...ours.map((r) => r.key)])]
    .sort((a, b) => a.localeCompare(b, "fr", { numeric: true }));
  return keys.map((key) => ({
    key,
    optymo: optymo.find((g) => g.key === key) ?? null,
    ours: ours.find((r) => r.key === key)?.model ?? null,
    ml: ours.find((r) => r.key === key)?.ml ?? null,
    nn: ours.find((r) => r.key === key)?.nn ?? null,
  }));
}

/** Heures (clés "00"–"23", heure de Paris) des 24 h avant `to` : la plus ancienne d'abord, celle de `to` en dernier. */
function rolling24h(rows: Row[], to = ""): Row[] {
  const now = Number(new Date(to).toLocaleString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", hourCycle: "h23" }).slice(0, 2));
  const age = (k: string) => (now - Number(k) + 24) % 24;
  return [...rows].sort((a, b) => age(b.key) - age(a.key));
}

const th = "px-3 py-2 text-right font-semibold text-ardoise first:text-left";
const td = "border-t border-trait px-3 py-2 text-right tabular-nums first:text-left";

/** Une valeur de tableau ; la meilleure de la ligne porte une coche, pas seulement une couleur. */
function Best({ on, children }: { on: boolean; children: ReactNode }) {
  if (!on) return <>{children}</>;
  return (
    <span className="inline-flex items-center gap-1 font-semibold text-bien">
      <Icon name="check" className="size-4" /><span className="sr-only">Meilleur : </span>{children}
    </span>
  );
}

function Legend({ series }: { series: { label: string; color: string }[] }) {
  return (
    <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
      {series.map((x) => (
        <li key={x.label} className="flex items-center gap-2"><span className="size-3 rounded-[3px]" style={{ background: x.color }} />{x.label}</li>
      ))}
    </ul>
  );
}

const summary = "min-h-11 content-center font-semibold text-azur-700";

function CompareSection({ title, note, keyLabel, label, rows, metric, series, loading }: {
  title: string; note?: string; keyLabel: string; label: (k: string) => string; rows: Row[]; metric: Metric; series: Series[]; loading?: boolean;
}) {
  const chart = rows.map((r) => ({ key: label(r.key), ...Object.fromEntries(series.map((x) => [x.key, r[x.key]?.[metric]])) }));
  const m = metricOf(metric);
  const tick = { fontSize: 13, fill: "var(--color-ardoise)" };
  return (
    <section className={card}>
      <h3 className="text-xl">{title}</h3>
      <p className="mb-3 max-w-prose text-sm text-ardoise">{m.label}. {m.better} {note}</p>
      {rows.length === 0 ? <p className="text-ardoise">{loading ? "Calcul en cours…" : "Pas encore de données."}</p> : (
        <>
          <Legend series={series} />
          {/* Sur téléphone, le graphique défile plutôt que d'avoir des barres d'un pixel. */}
          <div className="mt-3 overflow-x-auto">
            <ResponsiveContainer width="100%" minWidth={58 + 7 * chart.length * series.length} height={240}>
              <BarChart data={chart} barGap={2} barCategoryGap="22%" margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
                <CartesianGrid vertical={false} stroke="var(--color-trait)" />
                <XAxis dataKey="key" tickLine={false} axisLine={{ stroke: "var(--color-axe)" }} tick={tick} />
                <YAxis width={58} tickLine={false} axisLine={false} tick={tick} tickFormatter={(v: number) => `${v.toLocaleString("fr-FR", { maximumFractionDigits: 2 })} ${unit(metric)}`} />
                {metric === "bias" && <ReferenceLine y={0} stroke="var(--color-ardoise)" />}
                <Tooltip cursor={{ fill: "var(--color-azur-50)" }} separator=" : "
                  formatter={(v, k) => [show(Number(v), metric), SERIES.find((x) => x.key === k)?.label]} />
                {series.map((x) => <Bar key={x.key} dataKey={x.key} fill={x.color} maxBarSize={24} radius={[4, 4, 0, 0]} isAnimationActive={false} />)}
              </BarChart>
            </ResponsiveContainer>
          </div>
          <details className="mt-2">
            <summary className={summary}>Voir les chiffres</summary>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr>
                    <th className={th}>{keyLabel}</th>
                    {series.map((x) => <th key={x.key} className={th}>{x.label}</th>)}
                    <th className={th}>Prévisions évaluées ({series.map((x) => x.label).join(" / ")})</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const w = winner(r, metric, series);
                    return (
                      <tr key={r.key}>
                        <td className={td}>{label(r.key)}</td>
                        {series.map((x) => (
                          <td key={x.key} className={td}><Best on={w === x.key}>{r[x.key] ? show(r[x.key]![metric], metric) : "–"}</Best></td>
                        ))}
                        <td className={`${td} text-ardoise`}>{series.map((x) => (r[x.key] ? fmt(r[x.key]!.n) : "–")).join(" / ")}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </section>
  );
}

/** Le tableau des indicateurs. Choisir une ligne règle toute la suite de la page dessus. */
function Overview({ row, baseline, metric, onMetric, series }: {
  row: Row; baseline: Summary; metric: Metric; onMetric: (m: Metric) => void; series: Series[];
}) {
  // À quatre, les valeurs restent sous le texte jusqu'aux grands écrans : à côté, il n'aurait plus de place.
  const four = series.length === 4;
  const cols = four ? "sm:grid-cols-4 lg:grid-cols-[1fr_repeat(4,9.5rem)]" : series.length === 3 ? "sm:grid-cols-[1fr_repeat(3,7.5rem)]" : "sm:grid-cols-[1fr_repeat(2,8.5rem)]";
  const small = series.length === 3 ? "grid-cols-3" : "grid-cols-2";
  const value = four ? "pl-7 lg:pl-0 lg:text-right" : "pl-7 sm:pl-0 sm:text-right";
  return (
    <section className={card}>
      <h3 className="text-xl">Les cinq indicateurs</h3>
      <p className="mb-3 text-sm text-ardoise">Choisissez-en un : les graphiques plus bas le détaillent.</p>
      <div role="radiogroup" aria-label="Indicateur affiché dans les graphiques" className="-mx-2 space-y-1">
        {METRICS.map((m) => {
          const w = winner(row, m.key, series);
          const on = metric === m.key;
          return (
            <label key={m.key}
              className={`grid cursor-pointer gap-x-3 gap-y-2 rounded-md px-3 py-3 has-focus-visible:outline-3 has-focus-visible:outline-azur-600 ${small} ${cols} ${on ? "bg-azur-100" : "hover:bg-azur-50"}`}>
              <span className={`col-span-full flex gap-3 ${four ? "lg:col-span-1" : "sm:col-span-1"}`}>
                <input type="radio" name="metric" checked={on} onChange={() => onMetric(m.key)} className="mt-1 size-4 shrink-0 accent-azur-600 outline-none" />
                <span>
                  <span className="block font-semibold">{m.label}</span>
                  <span className="block text-sm text-pretty text-ardoise">
                    {m.help}
                    {on && m.key !== "bias" && baseline && ` Repère : ${show(baseline[m.key], m.key)} en divisant simplement la distance par 18 km/h.`}
                  </span>
                </span>
              </span>
              {series.map((x) => (
                <span key={x.key} className={value}>
                  <span className={`flex items-center gap-1.5 text-sm text-ardoise ${four ? "lg:justify-end" : "sm:justify-end"}`}>
                    <span className="size-2.5 shrink-0 rounded-[3px]" style={{ background: x.color }} />{x.label}
                  </span>
                  <span className="font-display text-2xl font-bold whitespace-nowrap">
                    <Best on={w === x.key}>{row[x.key] ? show(row[x.key]![m.key], m.key) : "–"}</Best>
                  </span>
                </span>
              ))}
            </label>
          );
        })}
      </div>
    </section>
  );
}

// Du plus tôt au plus tard. Rouge et orange restent séparés par le gris : ils se ressemblent en thème sombre.
const PUNCTUALITY = [
  { key: "early", label: "En avance", help: "Plus d'une minute avant l'horaire : en venant à l'heure, on rate le bus.", color: "var(--color-vide)" },
  { key: "ok", label: "À l'heure", help: "D'une minute avant à 5 min après l'horaire.", color: "var(--color-axe)" },
  { key: "late", label: "En retard", help: "Plus de 5 min après l'horaire.", color: "var(--color-peu)" },
] as const;
const passesOf = (r: Punctuality) => r.early + r.ok + r.late;
const percent = (n: number, total: number) => `${fmt(100 * n / total)}\u00a0%`;

function PunctualityTable({ keyLabel, label, rows }: { keyLabel: string; label: (k: string) => string; rows: Punctuality[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full">
        <thead>
          <tr><th className={th}>{keyLabel}</th>{PUNCTUALITY.map((x) => <th key={x.key} className={th}>{x.label}</th>)}<th className={th}>Passages</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td className={td}>{label(r.key)}</td>
              {PUNCTUALITY.map((x) => <td key={x.key} className={td}>{percent(r[x.key], passesOf(r))}</td>)}
              <td className={`${td} text-ardoise`}>{fmt(passesOf(r))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Les bus face à l'horaire officiel : au total, par heure et par ligne. */
function PunctualitySection({ byLigne, byHour }: Stats["punctuality"]) {
  const sum = (k: "early" | "ok" | "late") => byLigne.reduce((s, r) => s + r[k], 0);
  const all: Punctuality = { key: "all", early: sum("early"), ok: sum("ok"), late: sum("late") };
  const hour = (k: string) => `${Number(k)} h`;
  const tick = { fontSize: 13, fill: "var(--color-ardoise)" };
  return (
    <section className={card}>
      <h3 className="text-xl">Les bus sont-ils à l'heure ?</h3>
      <p className="max-w-prose text-sm text-ardoise">Passages réels aux arrêts, comparés à l'horaire officiel d'Optymo.</p>
      {byLigne.length === 0 ? <p className="mt-3 text-ardoise">Pas encore de données.</p> : (
        <>
          <dl className="mt-4 grid gap-4 sm:grid-cols-3">
            {PUNCTUALITY.map((x) => (
              <div key={x.key}>
                <dt className="flex items-center gap-2 text-sm text-ardoise"><span className="size-3 rounded-[3px]" style={{ background: x.color }} />{x.label}</dt>
                <dd className="font-display text-2xl font-bold">{percent(all[x.key], passesOf(all))}</dd>
                <dd className="text-sm text-pretty text-ardoise">{x.help}</dd>
              </div>
            ))}
          </dl>
          <h4 className="mt-6 font-semibold">Selon l'heure</h4>
          <ResponsiveContainer width="100%" height={240} className="mt-3">
            <BarChart data={byHour} stackOffset="expand" barCategoryGap="22%" margin={{ top: 8, right: 0, bottom: 0, left: 0 }}>
              <CartesianGrid vertical={false} stroke="var(--color-trait)" />
              <XAxis dataKey="key" tickFormatter={hour} tickLine={false} axisLine={{ stroke: "var(--color-axe)" }} tick={tick} />
              <YAxis width={58} ticks={[0, 0.25, 0.5, 0.75, 1]} tickLine={false} axisLine={false} tick={tick} tickFormatter={(v: number) => percent(v, 1)} />
              <Tooltip cursor={{ fill: "var(--color-azur-50)" }} separator=" : " itemSorter={(x) => PUNCTUALITY.findIndex((p) => p.key === x.dataKey)} itemStyle={{ color: "var(--color-encre)" }}
                labelFormatter={(k, [bar]) => `${hour(String(k))}${bar ? `, ${fmt(passesOf(bar.payload))} passages` : ""}`}
                formatter={(v, k, bar) => [percent(Number(v), passesOf(bar.payload)), PUNCTUALITY.find((x) => x.key === k)?.label]} />
              {PUNCTUALITY.map((x) => (
                <Bar key={x.key} dataKey={x.key} stackId="passages" fill={x.color} stroke="var(--color-surface)" strokeWidth={2} maxBarSize={28} isAnimationActive={false} />
              ))}
            </BarChart>
          </ResponsiveContainer>
          <details className="mt-2">
            <summary className={summary}>Voir les chiffres</summary>
            <PunctualityTable keyLabel="Heure" label={hour} rows={byHour} />
          </details>
          <h4 className="mt-4 font-semibold">Selon la ligne</h4>
          <PunctualityTable keyLabel="Ligne" label={(k) => k} rows={byLigne} />
          <p className="mt-3 max-w-prose text-sm text-ardoise">
            {fmt(passesOf(all))} passages des lignes urbaines, sans le premier ni le dernier arrêt. Un bus sans GPS, ou à plus de
            20 min de son horaire, n'est pas compté.
          </p>
        </>
      )}
    </section>
  );
}

const OFTEN = 0.05; // part du temps au-delà de laquelle une station vide ou sans place annoncée se remarque

/** Stations de vélos vides (rien à prendre) ou sans place annoncée pour en rendre un, en part des relevés. */
function StationsSection({ stations }: { stations: Stats["bikes"] }) {
  const sorted = stations.toSorted((a, b) => (b.empty + b.full) / b.n - (a.empty + a.full) / a.n);
  const often = sorted.filter((s) => s.empty / s.n > OFTEN || s.full / s.n > OFTEN);
  const others = sorted.filter((s) => !often.includes(s));
  const table = (rows: Stats["bikes"]) => (
    <div className="overflow-x-auto">
      <table className="w-full">
        <thead><tr><th className={th}>Station</th><th className={th}>Vide</th><th className={th}>Fois vide</th><th className={th}>Durée habituelle</th><th className={th}>Plus de place annoncée</th><th className={th}>Maximum vu</th></tr></thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.key}><td className={td}>{s.key}</td><td className={td}>{percent(s.empty, s.n)}</td><td className={td}>{s.spells}</td><td className={td}>{s.spell === null ? "" : lasting(s.spell * 60_000)}</td><td className={td}>{percent(s.full, s.n)}</td><td className={td}>{s.max} pour {s.capacity}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <section className={card}>
      <h3 className="text-xl">Stations de vélos vides ou sans place annoncée</h3>
      <p className="mb-3 max-w-prose text-sm text-ardoise">
        Part du temps, nuit comprise, sans aucun vélo à prendre ou sans aucune place annoncée pour en rendre un. Durée habituelle : une fois sur deux, la station reste vide moins longtemps. Certaines
        stations acceptent plus de vélos que de places annoncées : voir le maximum.
      </p>
      {stations.length === 0 ? <p className="text-ardoise">Pas encore de données.</p> : (
        <>
          {often.length > 0 ? table(often) : <p>Aucune station n'est vide ou sans place annoncée plus de 5 % du temps.</p>}
          {others.length > 0 && (
            <details className="mt-2">
              <summary className={summary}>Voir les autres stations ({others.length})</summary>
              {table(others)}
            </details>
          )}
        </>
      )}
    </section>
  );
}

/** Vélos pris aux stations : l'heure, puis les stations les plus utilisées. */
function TakenSection({ byHour, byStation }: Stats["bikesTaken"]) {
  const hour = (k: string) => `${Number(k)} h`;
  const tick = { fontSize: 13, fill: "var(--color-ardoise)" };
  const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0")).map((key) => ({ key, n: byHour.find((h) => h.key === key)?.n ?? 0 }));
  const total = byStation.reduce((s, r) => s + r.n, 0);
  const sorted = byStation.toSorted((a, b) => b.n - a.n);
  const table = (keyLabel: string, rows: { key: string; n: number }[], label = (k: string) => k) => (
    <table className="w-full max-w-md">
      <thead><tr><th className={th}>{keyLabel}</th><th className={th}>Vélos pris</th></tr></thead>
      <tbody>{rows.map((r) => <tr key={r.key}><td className={td}>{label(r.key)}</td><td className={td}>{fmt(r.n)}</td></tr>)}</tbody>
    </table>
  );
  return (
    <section className={card}>
      <h3 className="text-xl">Quand prend-on un vélo ?</h3>
      {!total ? <p className="mt-3 text-ardoise">Pas encore de données.</p> : (
        <>
          <p className="max-w-prose text-sm text-ardoise">
            Au moins {fmt(total)} vélos pris sur la période, par heure. C'est un minimum : un vélo pris et un autre rendu entre deux relevés ne se
            voient pas, et les départs de 4 vélos ou plus d'un coup, sans doute le camion d'Optymo, ne sont pas comptés.
          </p>
          <ResponsiveContainer width="100%" height={220} className="mt-3">
            <BarChart data={hours} barCategoryGap="22%" margin={{ top: 8, right: 0, bottom: 0, left: 0 }}>
              <CartesianGrid vertical={false} stroke="var(--color-trait)" />
              <XAxis dataKey="key" interval={2} tickFormatter={hour} tickLine={false} axisLine={{ stroke: "var(--color-axe)" }} tick={tick} />
              <YAxis width={44} allowDecimals={false} tickLine={false} axisLine={false} tick={tick} />
              <Tooltip cursor={{ fill: "var(--color-azur-50)" }} separator=" : " itemStyle={{ color: "var(--color-encre)" }}
                labelFormatter={(k) => `De ${hour(String(k))} à ${Number(k) + 1} h`} formatter={(v) => [fmt(Number(v)), "Vélos pris, au moins"]} />
              <Bar dataKey="n" fill="var(--color-courbe)" maxBarSize={28} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
          <details className="mt-2"><summary className={summary}>Voir les chiffres</summary>{table("Heure", hours, hour)}</details>
          <h4 className="mt-4 font-semibold">Stations les plus utilisées</h4>
          {table("Station", sorted.slice(0, 5))}
          <details className="mt-2"><summary className={summary}>Voir les autres stations ({sorted.length - 5})</summary>{table("Station", sorted.slice(5))}</details>
        </>
      )}
    </section>
  );
}

const BIKE_SERIES = [
  { key: "persistence", label: "Rien ne change", color: OPTYMO },
  { key: "model", label: "Habitudes", color: OURS },
  { key: "ml", label: "Habitudes + ML", color: ML },
] as const;

const BIKE_VERDICT: Record<BikeServed, string> = {
  now: "Le plus juste est de supposer que la station garde ses vélos : le site montre donc le nombre actuel, sans prévision.",
  model: "Les habitudes de la station font mieux que son nombre actuel : le site s'en sert jusqu'à 1 h.",
  ml: "Les habitudes corrigées par le ML font mieux que le nombre actuel : le site s'en sert jusqu'à 1 h.",
};
const SERIES_OF = { now: "persistence", model: "model", ml: "ml" } as const;

/** Vélos : erreur moyenne des prévisions de vélos disponibles, sur la plus récente des 3 fenêtres de validation. */
function BikeSection({ ml }: { ml: Stats["bikeMl"] }) {
  const w = ml.validation?.windows.at(-1);
  const rows: BikeRowStats[] = w ? [w.overall, ...w.byHorizon] : [];
  const hour = w?.byHorizon.at(-1)?.[SERIES_OF[ml.served]];
  return (
    <section className={card}>
      <h3 className="text-xl">Prévision des vélos disponibles</h3>
      <p className="max-w-prose text-sm text-ardoise">
        Écart moyen, en vélos, entre la prévision et le nombre réellement disponible. Plus c'est bas, mieux c'est.
      </p>
      {w && (
        <p className="mt-3 max-w-prose">
          <b className="font-semibold">
            {ml.served === "now" && ml.validation?.serve !== "now"
              ? "Une prévision fait mieux que le nombre actuel sur ces périodes, mais pas encore sur la dernière heure : le site montre donc le nombre actuel."
              : BIKE_VERDICT[ml.served]}
          </b>
          {hour && ` Une heure plus tard, ce nombre est juste à 1 vélo près dans ${Math.round(hour.within1)} % des cas.`}
        </p>
      )}
      {!w ? <p className="mt-3 text-ardoise">Pas encore de validation.</p> : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr><th className={th}>Échéance</th>{BIKE_SERIES.map((x) => <th key={x.key} className={th}>{x.label}</th>)}<th className={th}>À 1 vélo près</th><th className={th}>Prévisions</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                // Arrondi comme affiché : pas de vainqueur à égalité visible.
                const vals = BIKE_SERIES.map((x) => (r[x.key] ? Math.round(r[x.key]!.mae * 100) : Infinity));
                const best = Math.min(...vals);
                return (
                  <tr key={r.key}>
                    <td className={td}>{r.key === "all" ? "Toutes" : `Dans ${r.key} min`}</td>
                    {BIKE_SERIES.map((x, i) => (
                      <td key={x.key} className={td}>
                        <Best on={vals[i] === best && vals.filter((v) => v === best).length === 1}>
                          {r[x.key] ? r[x.key]!.mae.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "–"}
                        </Best>
                      </td>
                    ))}
                    <td className={td}>{r[SERIES_OF[ml.served]] ? `${Math.round(r[SERIES_OF[ml.served]]!.within1)} %` : "–"}</td>
                    <td className={`${td} text-ardoise`}>{r.model ? fmt(r.model.n) : "–"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <details className="mt-2">
        <summary className={summary}>Comprendre ces trois méthodes</summary>
        <ul className="max-w-prose list-disc space-y-1 pl-5 text-sm">
          <li><b className="font-semibold">Rien ne change</b> suppose que la station garde ses vélos actuels.</li>
          <li><b className="font-semibold">Habitudes</b> suit ce que la station fait d'ordinaire à cette heure.</li>
          <li><b className="font-semibold">Habitudes + ML</b> corrige les habitudes selon la tendance récente, la météo et le calendrier.</li>
        </ul>
        <p className="mt-2 max-w-prose text-sm text-ardoise">
          Une méthode n'est utilisée en direct que si elle fait mieux que « Rien ne change » sur 3 périodes de test et sur la
          dernière heure. « À 1 vélo près » : part des prévisions justes à 1 vélo près, avec la méthode utilisée.
          {w && ` Période de test : du ${dateTime(w.split)} au ${dateTime(w.to)}.`}
        </p>
      </details>
    </section>
  );
}

/** Tracés de la carte : combien suivent les rues d'OpenStreetMap, et pourquoi les autres gardent celui d'Optymo. */
function LinesSection({ lines }: { lines: Stats["lines"] }) {
  const { fallbacks, pending } = lines;
  return (
    <section className={card}>
      <h3 className="text-xl">Tracés des lignes sur la carte</h3>
      <p className="max-w-prose">
        <b className="font-semibold">{lines.matched} tracés sur {lines.total}</b> recalés sur les rues d'OpenStreetMap
        {fallbacks.length > 0 && `, ${fallbacks.length} avec le tracé d'Optymo`}
        {pending > 0 && `, ${pending} en attente de calcul`}.
      </p>
      <p className="max-w-prose text-sm text-ardoise">
        {lines.at && `Dernier calcul : ${dateTime(lines.at)}. `}
        Seul l'affichage change : les prévisions utilisent toujours les tracés d'Optymo.
      </p>
      {fallbacks.length > 0 && (
        <details className="mt-2">
          <summary className={summary}>Voir les tracés non recalés</summary>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead><tr><th className={th}>Ligne</th><th className={th}>Tracé</th><th className={th}>Raison</th></tr></thead>
              <tbody>
                {fallbacks.map((f) => (
                  <tr key={f.shape_id}><td className={td}>{f.ligne}</td><td className={td}>{f.shape_id}</td><td className={td}>{f.reason}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}

/** Le résultat en une phrase, tiré des indicateurs affichés. */
function verdict(row: Row, series: Series[]) {
  if (!row.optymo) return "Aucune annonce d'Optymo à comparer sur cette période";
  const wins = METRICS.map((m) => winner(row, m.key, series));
  const optymo = wins.filter((w) => w === "optymo").length;
  const ours = wins.filter((w) => w !== null && w !== "optymo").length;
  const on = (n: number) => `sur ${n} indicateur${n > 1 ? "s" : ""}`;
  if (ours === optymo) return ours === 0 ? "Optymo et Optymouais font jeu égal" : `Match nul : chacun fait mieux ${on(ours)}`;
  const [first, a, second, b] = ours > optymo ? ["Optymouais", ours, "Optymo", optymo] : ["Optymo", optymo, "Optymouais", ours];
  return `${first} prévoit mieux ${on(a as number)}, ${second} ${b === 0 ? "sur aucun" : `sur ${b}`}`;
}

function BusComparison({ days, stats }: { days: number; stats: Stats | null }) {
  const [metric, setMetric] = useState<Metric>("median");
  const { data: bt, error: btError } = usePoll<Backtest>(`/api/model/backtest?days=${days}`, 10 * 60_000);
  // Par heure : notés sur les dernières 24 h glissantes (entraînés sur la période choisie avant elles).
  const { data: bt24, error: bt24Error } = usePoll<Backtest>(`/api/model/backtest?days=${days}&testHours=24`, 10 * 60_000);

  if (btError) return <p className={`${card} text-vide`} role="alert">Comparaison indisponible. Nouvel essai dans 10 min, ou rechargez la page.</p>;
  if (!bt) {
    return (
      <p className={`${card} text-ardoise`} role="status">
        Calcul de la comparaison, une à deux minutes… S'il ne se passe rien, il n'y a pas encore assez de passages sur cette période.
      </p>
    );
  }
  const { optymo } = bt;
  const row: Row = { key: "all", optymo: optymo.overall, ours: bt.overall.model, ml: bt.overall.ml, nn: bt.overall.nn };
  // Tant qu'une correction (ML ou neurones) est vide, elle donne exactement nos chiffres : inutile de les répéter.
  const empty = SERIES.filter((x) => (x.key === "ml" || x.key === "nn") && METRICS.every((m) => row[x.key]?.[m.key] === row.ours?.[m.key]));
  const series = SERIES.filter((x) => !empty.includes(x));
  const shared = { metric, series };
  const ml = stats?.ml;
  const hours = optymo.byHour.length;

  return (
    <>
      <section>
        <p className="font-display text-3xl leading-tight font-bold text-balance sm:text-4xl">{/* Sans le réseau : personne ne voit ses prévisions. */ verdict(row, series.filter((x) => x.key !== "nn"))}</p>
        {hours > 0 && hours < 6 && (
          <p className="mt-3 max-w-prose rounded-md bg-or/20 px-3 py-2 text-sm">
            Résultat provisoire : les bus comparés ne couvrent que {hours} heure{hours > 1 ? "s" : ""} de la journée.
          </p>
        )}
        <p className="mt-3 max-w-prose">
          Quand une prévision dit « bus dans 6 min », nous regardons à quelle heure le bus est vraiment passé, d'après son
          GPS. L'écart entre les deux est l'erreur.
        </p>
        <details className="mt-1">
          <summary className={summary}>Qui est comparé, et comment</summary>
          <ul className="max-w-prose list-disc space-y-1 pl-5 text-sm">
            <li><b className="font-semibold">Optymo</b> : les temps d'attente affichés aux arrêts et sur le site officiel.</li>
            <li><b className="font-semibold">Optymouais</b> : notre estimation, apprise sur les trajets passés et la position GPS des bus.</li>
            <li>
              <b className="font-semibold">Optymouais ML</b> : la même, corrigée par apprentissage automatique selon l'allure récente des bus,
              le retard sur l'horaire, la météo, le calendrier et les perturbations.
            </li>
            <li>
              <b className="font-semibold">Optymouais neurones</b> : la même, corrigée par un petit réseau de neurones, qui apprend aussi les
              habitudes de chaque ligne et de chaque tronçon. Il sert à la comparaison, jamais aux heures affichées sur le site.
            </li>
          </ul>
          <div className="mt-2 max-w-prose space-y-2 text-sm text-ardoise">
            <p>
              Optymouais a appris sur {fmt(bt.trainSegments)} trajets entre arrêts jusqu'au {dateTime(bt.split)}. Tous
              sont notés sur la même période, du {dateTime(bt.split)} au {dateTime(bt.to)}, sur les lignes urbaines
              (Optymo n'annonce rien pour le suburbain) et pour des attentes jusqu'à 30 min.
            </p>
            <p>
              Prévisions évaluées : {series.map((x) => `${row[x.key] ? fmt(row[x.key]!.n) : "–"} pour ${x.label}`).join(", ")}.
              Optymo est relevé toutes les minutes par arrêt, les bus toutes les 30 s : le nombre de prévisions diffère donc
              pour les mêmes passages. Au-delà de 10 000 passages, nous ne notons qu'une partie des positions des bus, prise sur toute la période.
            </p>
            {ml && (
              <p>
                {ml.active
                  ? "La correction ML est utilisée en direct : elle fait mieux que Optymouais sur les tests et sur la dernière heure."
                  : "La correction ML n'est pas encore utilisée en direct : elle doit d'abord faire mieux que Optymouais sur 3 périodes de test et sur la dernière heure."}
                {ml.live.n > 0 &&
                  ` Dernière heure : écart moyen ${ml.live.model.toLocaleString("fr-FR", { maximumFractionDigits: 2 })} min sans ML, ${ml.live.ml.toLocaleString("fr-FR", { maximumFractionDigits: 2 })} min avec (${fmt(ml.live.n)} passages).`}
              </p>
            )}
          </div>
        </details>
        {empty.length > 0 && (
          <p className="mt-1 max-w-prose text-sm text-ardoise">
            Mêmes chiffres que Optymouais sur cette période, donc pas affiché : {empty.map((x) => x.label).join(", ")}.
          </p>
        )}
      </section>

      <Overview row={row} baseline={bt.overall.baseline} onMetric={setMetric} {...shared} />
      {/* Le biais par attente annoncée : par attente réelle, les bus en avance tombent dans les tranches courtes, qui semblent toutes négatives. */}
      <CompareSection {...shared} title="Selon l'attente" keyLabel={metric === "bias" ? "Attente annoncée" : "Attente réelle"}
        note={metric === "bias" ? "Bus classés selon l'attente annoncée." : "Bus classés selon l'attente réelle : plus il est loin, plus son arrivée est difficile à prévoir."}
        label={(k) => `${k.replace("-", " à ")} min`}
        rows={metric === "bias" ? merge(optymo.byForecast, bt.byForecast) : merge(optymo.byBucket, bt.byBucket)} />
      <CompareSection {...shared} title="Selon l'heure" keyLabel="Heure" loading={!bt24 && !bt24Error} note="Dernières 24 h, la plus récente à droite."
        label={(k) => `${Number(k)} h`} rows={rolling24h(merge(bt24?.optymo.byHour, bt24?.byHour), bt24?.to)} />
      <CompareSection {...shared} title="Selon la ligne" keyLabel="Ligne" label={(k) => k} rows={merge(optymo.byLigne, bt.byLigne)} />
    </>
  );
}

function Collected({ stats }: { stats: Stats }) {
  const daysList = [...new Set(Object.values(stats.perDay).flat().map((r) => r.day))].sort().reverse();
  const count = (t: keyof Stats["perDay"], d: string) => stats.perDay[t].find((r) => r.day === d)?.n ?? 0;
  const day = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });
  const totals: [string, string][] = [
    ["Positions GPS", fmt(stats.totals.positions)], ["Annonces aux arrêts", fmt(stats.totals.passages)],
    ["Passages détectés", fmt(stats.totals.arrivals)], ["Dernier relevé", stats.last ? dateTime(stats.last) : "–"],
  ];
  return (
    <section className={card}>
      <h3 className="text-xl">Données collectées</h3>
      <p className="max-w-prose text-sm text-ardoise">
        Les passages sont déduits des positions GPS : c'est l'heure réelle à laquelle les prévisions sont comparées.
      </p>
      <dl className="mt-4 grid grid-cols-2 gap-4 lg:grid-cols-4">
        {totals.map(([k, v]) => (
          <div key={k}><dt className="text-sm text-ardoise">{k}</dt><dd className="font-display text-2xl font-bold">{v}</dd></div>
        ))}
      </dl>
      <details className="mt-2">
        <summary className={summary}>Détail par jour et interruptions</summary>
        <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead><tr>{["Jour", "Positions", "Annonces", "Passages"].map((x) => <th key={x} className={th}>{x}</th>)}</tr></thead>
              <tbody>
                {daysList.map((d) => (
                  <tr key={d}>
                    <td className={td}>{day(d)}</td><td className={td}>{fmt(count("positions", d))}</td>
                    <td className={td}>{fmt(count("passages", d))}</td><td className={td}>{fmt(count("arrivals", d))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div>
            <h4 className="py-2 font-semibold text-ardoise">Interruptions de plus de 5 min</h4>
            {stats.gaps.length === 0 ? <p>Aucune.</p> : (
              <ul className="space-y-1 text-sm tabular-nums">
                {stats.gaps.map((g) => <li key={g.from}>du {dateTime(g.from)} au {dateTime(g.to)}</li>)}
              </ul>
            )}
          </div>
        </div>
      </details>
    </section>
  );
}

const LICENCES = {
  odbl: ["ODbL 1.0", "https://opendatacommons.org/licenses/odbl/1-0/"],
  lo: ["Licence Ouverte 2.0", "https://github.com/etalab/licence-ouverte/blob/master/LO.md"],
  ccby: ["CC BY 4.0", "https://creativecommons.org/licenses/by/4.0/deed.fr"],
  optymo: ["Droits réservés, pas de licence ouverte", "https://www.optymo.fr/mentions-legales/"],
  mit: ["MIT", "https://opensource.org/license/mit"],
  bsd2: ["BSD 2-Clause", "https://opensource.org/license/bsd-2-clause"],
  apache: ["Apache 2.0", "https://www.apache.org/licenses/LICENSE-2.0"],
  mpl: ["MPL 2.0", "https://www.mozilla.org/MPL/2.0/"],
  ofl: ["SIL OFL 1.1", "https://openfontlicense.org/open-font-license-official-text/"],
  hippocratic: ["Hippocratic 2.1", "https://firstdonoharm.dev/version/2/1/license/"],
} as const;
type Credit = { name: string; url: string; owner: string; licence: keyof typeof LICENCES; use: string };

// Mentions exigées par les licences : tout nouveau paquet ou toute nouvelle source s'ajoute ici.
const SOURCES: Credit[] = [
  { name: "Horaires du réseau Optymo", url: "https://transport.data.gouv.fr/datasets/arrets-circuits-et-horaires-du-reseau-optymo-de-belfort", owner: "Optymo - Belfort", licence: "odbl", use: "Horaires, arrêts et accessibilité" },
  { name: "Vélos en libre-service Optymo", url: "https://transport.data.gouv.fr/datasets/optymo-velo-en-libre-service", owner: "Optymo - Belfort", licence: "odbl", use: "Stations, vélos et places" },
  { name: "Site d'Optymo", url: "https://www.optymo.fr/", owner: "© Optymo", licence: "optymo", use: "Position des bus, annonces aux arrêts, tracés des lignes et infos trafic" },
  { name: "OpenStreetMap", url: "https://www.openstreetmap.org/copyright", owner: "© les contributeurs d'OpenStreetMap", licence: "odbl", use: "Fond de carte, rues, chemins et lieux" },
  { name: "Base Adresse Nationale", url: "https://www.data.gouv.fr/datasets/base-adresse-nationale", owner: "Base Adresse Nationale, par le géocodeur de l'IGN", licence: "lo", use: "Recherche d'adresses, interrogée en direct" },
  { name: "RGE ALTI", url: "https://www.data.gouv.fr/datasets/rge-alti-r", owner: "IGN", licence: "lo", use: "Montées des trajets à pied et à vélo, altitudes téléchargées en décembre 2026" },
  { name: "Jours fériés en France", url: "https://www.data.gouv.fr/datasets/jours-feries-en-france", owner: "data.gouv.fr", licence: "lo", use: "Prévisions, relus chaque jour" },
  { name: "Le calendrier scolaire", url: "https://data.education.gouv.fr/explore/dataset/fr-en-calendrier-scolaire/", owner: "Ministère de l'Éducation nationale", licence: "lo", use: "Prévisions, relu chaque jour" },
  { name: "Open-Meteo", url: "https://open-meteo.com/", owner: "Open-Meteo.com", licence: "ccby", use: "Météo de Belfort, combinée à nos relevés pour les prévisions" },
];
const SOFTWARE: Credit[] = [
  { name: "React", url: "https://react.dev/", owner: "© Meta Platforms, Inc. et ses filiales", licence: "mit", use: "Affichage du site" },
  { name: "Leaflet", url: "https://leafletjs.com/", owner: "© Volodymyr Agafonkin, CloudMade", licence: "bsd2", use: "Carte" },
  { name: "React Leaflet", url: "https://react-leaflet.js.org/", owner: "© Paul Le Cam et contributeurs", licence: "hippocratic", use: "Carte" },
  { name: "Recharts", url: "https://recharts.org/", owner: "© recharts", licence: "mit", use: "Graphiques" },
  { name: "jsQR", url: "https://github.com/cozmo/jsQR", owner: "Auteurs de jsQR", licence: "apache", use: "Lecture du QR code des vélos" },
  { name: "Tailwind CSS", url: "https://tailwindcss.com/", owner: "© Tailwind Labs, Inc.", licence: "mit", use: "Mise en forme" },
  { name: "Barlow et Barlow Semi Condensed", url: "https://github.com/jpt/barlow", owner: "© 2017 The Barlow Project Authors", licence: "ofl", use: "Polices, fournies par Fontsource" },
  { name: "Vite", url: "https://vite.dev/", owner: "© VoidZero Inc. et contributeurs", licence: "mit", use: "Construction du site" },
  { name: "TypeScript", url: "https://www.typescriptlang.org/", owner: "© Microsoft Corporation", licence: "apache", use: "Construction du site" },
  { name: "Deno", url: "https://deno.com/", owner: "© the Deno authors", licence: "mit", use: "Serveur" },
  { name: "Express", url: "https://expressjs.com/", owner: "© TJ Holowaychuk, Roman Shtylman, Douglas Christopher Wilson", licence: "mit", use: "Serveur" },
  { name: "web-push", url: "https://github.com/web-push-libs/web-push", owner: "© Marco Castelluccio", licence: "mpl", use: "Notifications" },
  { name: "Capacitor", url: "https://capacitorjs.com/", owner: "© 2017-present Drifty Co.", licence: "mit", use: "Applications Android et iPhone" },
  { name: "Background Geolocation", url: "https://github.com/capacitor-community/background-geolocation", owner: "© 2021 James Diacono", licence: "mit", use: "Position écran éteint, dans les applications" },
  { name: "AndroidX", url: "https://developer.android.com/jetpack/androidx", owner: "© The Android Open Source Project", licence: "apache", use: "Application Android" },
];

function Credits({ list }: { list: Credit[] }) {
  return (
    <ul className="my-3 grid gap-x-8 sm:grid-cols-2">
      {list.map((c) => {
        const [licence, url] = LICENCES[c.licence];
        return (
          <li key={c.name} className="border-t border-trait py-2">
            <a className={textLink} href={c.url}>{c.name}</a>
            <p className="text-sm">{c.use}.</p>
            <p className="text-sm text-ardoise">{c.owner} · <a className={textLink} href={url}>{licence}</a></p>
          </li>
        );
      })}
    </ul>
  );
}

function CreditsSection() {
  return (
    <section className={card}>
      <h3 className="text-xl">Sources et licences</h3>
      <p className="max-w-prose text-ardoise">
        Données d'Optymo, d'OpenStreetMap, de l'IGN, de la Base Adresse Nationale, de data.gouv.fr, du ministère de l'Éducation nationale et d'Open-Meteo.
        Site développé avec l'aide de <a className={textLink} href="https://claude.com/">Claude</a>, l'IA d'Anthropic.
      </p>
      <details className="mt-2">
        <summary className={summary}>Voir le détail et les licences</summary>
        <h4 className="pt-2 font-semibold">Données</h4>
        <Credits list={SOURCES} />
        <p className="max-w-prose text-sm text-ardoise">
          Citer ces producteurs ne veut pas dire qu'ils cautionnent ce site. Les horaires, les stations de vélos, les lieux et les tracés recalés
          sur les rues que le site redistribue restent sous licence ODbL.
        </p>
        <h4 className="pt-6 font-semibold">Logiciels</h4>
        <Credits list={SOFTWARE} />
        <a className={`${textLink} inline-flex min-h-11 items-center`} href="/licences.txt" target="_blank">Texte complet des licences des logiciels livrés avec le site</a>
      </details>
    </section>
  );
}

function VersionsSection() {
  return (
    <section className={card}>
      <h3 className="text-xl">Version {VERSIONS[0].version}</h3>
      <p className="text-ardoise">{VERSIONS[0].text}.</p>
      <details className="mt-2">
        <summary className={summary}>Voir toutes les versions</summary>
        <ol className="divide-y divide-trait">
          {VERSIONS.map((v) => (
            <li key={v.version} className={`flex gap-3 py-2 ${v.type === "majeure" ? "font-semibold" : ""}`}>
              <span className="w-14 shrink-0 tabular-nums">{v.version}</span>
              <span className="flex-1">{v.text}</span>
              <time dateTime={v.date} className="shrink-0 text-sm text-ardoise tabular-nums">{v.date.slice(8)}/{v.date.slice(5, 7)}/{v.date.slice(0, 4)}</time>
            </li>
          ))}
        </ol>
      </details>
    </section>
  );
}

export default function DataView() {
  const [days, setDays] = useState(7);
  const { data: stats, error } = usePoll<Stats>(`/api/stats?days=${days}`, 60_000, true);
  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 lg:py-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl">Qui prévoit le mieux l'arrivée des bus ?</h2>
        <label className="flex items-center gap-2 text-sm text-ardoise">
          Données des
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}
            className="h-11 rounded-md border border-trait bg-surface px-3 text-base font-semibold text-encre">
            {[1, 7, 14, 30].map((d) => <option key={d} value={d}>{d === 1 ? "24 dernières heures" : `${d} derniers jours`}</option>)}
          </select>
        </label>
      </header>
      {stats && stats.disruptions.length > 0 && (
        <section className="rounded-lg bg-or/20 px-4 py-3">
          <h3 className="text-lg">Perturbations en cours</h3>
          <ul className="list-disc pl-5 text-sm">
            {stats.disruptions.map((d, i) => <li key={i}>{d.label}{d.lignes.length > 0 && ` (ligne${d.lignes.length > 1 ? "s" : ""} ${d.lignes.join(", ")})`}</li>)}
          </ul>
        </section>
      )}
      <BusComparison key={days} days={days} stats={stats} />
      {error && <p className="text-vide" role="alert">Statistiques indisponibles. Nouvel essai dans une minute.</p>}
      {stats && <PunctualitySection {...stats.punctuality} />}
      {stats?.bikeMl && <BikeSection ml={stats.bikeMl} />}
      {stats && <TakenSection {...stats.bikesTaken} />}
      {stats && <StationsSection stations={stats.bikes} />}
      {stats?.lines && <LinesSection lines={stats.lines} />}
      {stats && <Collected stats={stats} />}
      <VersionsSection />
      <CreditsSection />
    </div>
  );
}
