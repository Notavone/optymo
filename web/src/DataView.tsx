import { useState } from "react";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { type Accuracy, type Backtest, type BacktestRow, type BikeRowStats, dateTime, type Group, type Stats, type Summary, usePoll } from "./api.ts";

const fmt = (n: number) => n.toLocaleString("fr-FR", { maximumFractionDigits: 1 });
const signed = (n: number) => (Math.abs(n) < 0.05 ? "0" : `${n > 0 ? "+" : ""}${fmt(n)}`);
const OPTYMO = "#9aa3b2";
const OURS = "#3b7dd8";
const ML = "#e08a2c";
type SeriesKey = "optymo" | "ours" | "ml";
const SERIES: { key: SeriesKey; label: string; color: string }[] = [
  { key: "optymo", label: "Optymo", color: OPTYMO },
  { key: "ours", label: "Optymouais", color: OURS },
  { key: "ml", label: "Optymouais ML", color: ML },
];

type Metric = "median" | "p90" | "bias" | "within2" | "early";
const METRICS: { key: Metric; label: string; help: string }[] = [
  { key: "median", label: "Erreur habituelle", help: "La moitié des prévisions se trompent de moins que ça (médiane de l'écart, en minutes)." },
  { key: "p90", label: "Erreur dans 9 cas sur 10", help: "90 % des prévisions se trompent de moins que ça : c'est le « pire cas courant »." },
  { key: "bias", label: "Biais", help: "Écart moyen avec son signe : positif, le bus passe plus tard que prévu ; négatif, plus tôt." },
  { key: "within2", label: "Fiables à 2 min près", help: "Part des prévisions qui se trompent de 2 min au plus. Ici, plus c'est haut, mieux c'est." },
  { key: "early", label: "Bus ratés", help: "Part des bus passés plus d'une minute avant l'heure prévue : en s'y fiant, on les rate." },
];
const show = (v: number, m: Metric) => (m === "bias" ? `${signed(v)} min` : `${fmt(v)} ${m === "within2" || m === "early" ? "%" : "min"}`);
// Plus petit = meilleur, sauf la part de prévisions fiables ; pour le biais, c'est l'écart à zéro qui compte. Arrondi comme affiché : pas de vainqueur à égalité visible.
const score = (s: Summary, m: Metric) => (s ? (m === "within2" ? -1 : 1) * Math.abs(Math.round(s[m] * 10)) : Infinity);

type Row = { key: string; optymo: Summary; ours: Summary; ml: Summary };
/** La série gagnante d'une ligne pour une métrique : strictement meilleure que les autres. */
const winner = (r: Row, m: Metric) => {
  const s = SERIES.map((x) => score(r[x.key], m));
  const best = Math.min(...s);
  return s.filter((v) => v === best).length === 1 ? SERIES[s.indexOf(best)].key : null;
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
  }));
}

/** Heures (clés "00"–"23", heure de Paris) dans l'ordre des 24 h glissantes : la plus ancienne d'abord, l'heure actuelle en dernier. */
function rolling24h(rows: Row[]): Row[] {
  const now = Number(new Date().toLocaleString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", hourCycle: "h23" }).slice(0, 2));
  const age = (k: string) => (now - Number(k) + 24) % 24;
  return [...rows].sort((a, b) => age(b.key) - age(a.key));
}

function Value({ s, m, best }: { s: Summary; m: Metric; best: boolean }) {
  if (!s) return <td className="muted">–</td>;
  return <td className={best ? "best" : ""}>{show(s[m], m)}</td>;
}

function CompareSection({ title, keyLabel, label, rows, metric }: {
  title: string; keyLabel: string; label: (k: string) => string; rows: Row[]; metric: Metric;
}) {
  const chart = rows.map((r) => ({ key: label(r.key), ...Object.fromEntries(SERIES.map((x) => [x.label, r[x.key]?.[metric]])) }));
  return (
    <section className="card">
      <h3>{title} : {METRICS.find((m) => m.key === metric)!.label.toLowerCase()}</h3>
      {rows.length === 0 ? <p className="muted">Pas encore de données.</p> : (
        <>
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={chart}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="key" />
              <YAxis width={56} tickFormatter={(v) => show(v, metric)} />
              <Tooltip formatter={(v) => show(Number(v), metric)} />
              <Legend />
              {SERIES.map((x) => <Bar key={x.key} dataKey={x.label} fill={x.color} />)}
            </BarChart>
          </ResponsiveContainer>
          <div className="scroll-x">
            <table className="compare">
              <thead>
                <tr>
                  <th>{keyLabel}</th>
                  {SERIES.map((x) => <th key={x.key}>{x.label}</th>)}
                  <th title={SERIES.map((x) => x.label).join(" / ")}>Prévisions évaluées</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const w = winner(r, metric);
                  return (
                    <tr key={r.key}>
                      <td>{label(r.key)}</td>
                      {SERIES.map((x) => <Value key={x.key} s={r[x.key]} m={metric} best={w === x.key} />)}
                      <td>{SERIES.map((x) => (r[x.key] ? fmt(r[x.key]!.n) : "–")).join(" / ")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function Overview({ optymo, ours, ml, baseline, metric, onMetric }: {
  optymo: Summary; ours: Summary; ml: Summary; baseline: Summary; metric: Metric; onMetric: (m: Metric) => void;
}) {
  const row: Row = { key: "all", optymo, ours, ml };
  return (
    <div className="cards three">
      {METRICS.map((m) => {
        const w = winner(row, m.key);
        return (
          <section key={m.key} className={`card versus pickable${metric === m.key ? " selected" : ""}`}>
            <h3><button type="button" className="link" aria-pressed={metric === m.key} onClick={() => onMetric(m.key)}>{m.label}</button></h3>
            <div className="versus-values">
              {SERIES.map((x) => (
                <div key={x.key} className={w === x.key ? "best" : ""}><b>{row[x.key] ? show(row[x.key]![m.key], m.key) : "–"}</b><span>{x.label}</span></div>
              ))}
            </div>
            <p className="muted small">{m.help}</p>
            {m.key !== "bias" && baseline && (
              <p className="muted small">Référence naïve (distance ÷ 18 km/h) : {show(baseline[m.key], m.key)}.</p>
            )}
          </section>
        );
      })}
      <section className="card versus">
        <h3>Prévisions évaluées</h3>
        <div className="versus-values">
          {SERIES.map((x) => <div key={x.key}><b>{row[x.key] ? fmt(row[x.key]!.n) : "–"}</b><span>{x.label}</span></div>)}
        </div>
        <p className="muted small">
          Optymo est relevé toutes les 2 min par arrêt, la position des bus toutes les 30 s : Optymouais a donc plus de
          prévisions pour les mêmes passages.
        </p>
      </section>
    </div>
  );
}

const BIKE_SERIES = [
  { key: "persistence", label: "Sans changement" },
  { key: "model", label: "Profils" },
  { key: "ml", label: "Profils + ML" },
] as const;

/** Vélos : erreur moyenne des prévisions de vélos disponibles, sur la plus récente des 3 fenêtres de validation. */
function BikeSection({ ml }: { ml: Stats["bikeMl"] }) {
  const w = ml.validation?.windows.at(-1);
  const rows: BikeRowStats[] = w ? [w.overall, ...w.byHorizon] : [];
  return (
    <section className="card">
      <h3>Vélos : vélos disponibles prévus</h3>
      <p className="muted small">
        Écart moyen, en vélos, entre la prévision et le nombre réellement disponible à l'échéance.
        « Sans changement » suppose que la station ne bouge pas ; « Profils » suit l'habitude de la station à cette heure ;
        « Profils + ML » corrige les profils selon la tendance récente, la météo et le calendrier.{" "}
        {ml.active
          ? "La correction ML est utilisée en direct."
          : "La correction ML n'est pas encore utilisée en direct : elle doit d'abord faire mieux que les profils sur 3 périodes de test et sur la dernière heure."}
      </p>
      {!w ? <p className="muted">Pas encore de validation.</p> : (
        <div className="scroll-x">
          <table className="compare">
            <thead>
              <tr><th>Échéance</th>{BIKE_SERIES.map((x) => <th key={x.key}>{x.label}</th>)}<th>Prévisions</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const vals = BIKE_SERIES.map((x) => r[x.key]?.mae ?? Infinity);
                const best = Math.min(...vals);
                return (
                  <tr key={r.key}>
                    <td>{r.key === "all" ? "Toutes" : `+${r.key} min`}</td>
                    {BIKE_SERIES.map((x, i) => (
                      <td key={x.key} className={vals[i] === best && vals.filter((v) => v === best).length === 1 ? "best" : ""}>
                        {r[x.key] ? `${fmt(r[x.key]!.mae)} vélo` : "–"}
                      </td>
                    ))}
                    <td>{r.model ? fmt(r.model.n) : "–"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {w && <p className="muted small">Période de test : du {dateTime(w.split)} au {dateTime(w.to)}.</p>}
    </section>
  );
}

export default function DataView() {
  const [days, setDays] = useState(7);
  const [metric, setMetric] = useState<Metric>("median");
  const { data: stats } = usePoll<Stats>(`/api/stats?days=${days}`, 60_000);
  const { data: bt } = usePoll<Backtest>(`/api/model/backtest?days=${days}`, 10 * 60_000);
  // Optymo noté sur la même fenêtre que Optymouais (après la date de coupure du backtest).
  const accUrl = bt ? `/api/accuracy?from=${encodeURIComponent(bt.split)}&to=${encodeURIComponent(bt.to)}` : null;
  const { data: acc, error } = usePoll<Accuracy>(accUrl, 5 * 60_000);
  // Par heure : notés sur les dernières 24 h glissantes (entraînés sur la période choisie avant elles).
  const { data: bt24 } = usePoll<Backtest>(`/api/model/backtest?days=${days}&testHours=24`, 10 * 60_000);
  const acc24Url = bt24 ? `/api/accuracy?from=${encodeURIComponent(bt24.split)}&to=${encodeURIComponent(bt24.to)}` : null;
  const { data: acc24 } = usePoll<Accuracy>(acc24Url, 5 * 60_000);

  const daysList = [...new Set(Object.values(stats?.perDay ?? {}).flat().map((r) => r.day))].sort().reverse();
  const count = (t: keyof Stats["perDay"], d: string) => stats?.perDay[t].find((r) => r.day === d)?.n ?? 0;

  return (
    <div className="panel data">
      <div className="row">
        <h2>Optymouais face à Optymo</h2>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Période">
          {[1, 7, 14, 30].map((d) => <option key={d} value={d}>{d} jour{d > 1 ? "s" : ""}</option>)}
        </select>
      </div>

      <section className="card intro">
        <p>
          À chaque attente annoncée (« bus dans 6 min »), on regarde à quelle heure le bus est <b>vraiment</b> passé à
          l'arrêt, d'après son GPS. L'écart entre les deux est l'erreur de la prévision : <b>plus elle est petite, mieux
          c'est</b>. La meilleure valeur de chaque comparaison est <span className="best">en vert</span>.
        </p>
        <ul className="small">
          <li><b>Optymo</b> : les temps d'attente affichés aux arrêts et sur le site officiel.</li>
          <li><b>Optymouais</b> : notre estimation, apprise sur les trajets passés et la position GPS des bus.</li>
          <li>
            <b>Optymouais ML</b> : la même, corrigée par un modèle d'apprentissage automatique qui tient compte de
            l'allure récente des bus (bouchons), du retard sur l'horaire, de la météo, du calendrier et des perturbations.
          </li>
        </ul>
        {stats?.ml && (
          <p className="muted small">
            {stats.ml.active
              ? "La correction ML est utilisée en direct : elle fait mieux que Optymouais sur les tests et sur la dernière heure."
              : "La correction ML n'est pas encore utilisée en direct : elle doit d'abord faire mieux que Optymouais sur 3 périodes de test et sur la dernière heure."}
            {stats.ml.live.n > 0 &&
              ` Dernière heure : écart moyen ${fmt(stats.ml.live.model)} min sans ML, ${fmt(stats.ml.live.ml)} min avec (${fmt(stats.ml.live.n)} passages).`}
          </p>
        )}
        {stats && stats.disruptions.length > 0 && (
          <p className="small">
            Perturbations en cours : {stats.disruptions.map((d) => `${d.label}${d.lignes.length ? ` (lignes ${d.lignes.join(", ")})` : ""}`).join(" ; ")}.
          </p>
        )}
        {bt && (
          <p className="muted small">
            Optymouais a appris sur {fmt(bt.trainSegments)} trajets entre arrêts jusqu'au {dateTime(bt.split)}. Les deux
            sont ensuite notés sur la même période, du {dateTime(bt.split)} au {dateTime(bt.to)}, sur les lignes urbaines
            (Optymo n'annonce rien pour le suburbain) et pour des attentes jusqu'à 30 min.
          </p>
        )}
      </section>

      {error && <p className="error">{error}</p>}
      {!bt ? <p className="muted">Pas encore assez de passages détectés.</p> : (
        <>
          <p className="muted small">Choisissez un indicateur : les graphiques et les tableaux des bus n'affichent que lui.</p>
          <Overview metric={metric} onMetric={setMetric} optymo={acc?.overall ?? null} ours={bt.overall.model} ml={bt.overall.ml} baseline={bt.overall.baseline} />
          <CompareSection
            metric={metric} title="Selon l'attente réelle" keyLabel="Attente"
            label={(k) => `${k.replace("-", " à ")} min`} rows={merge(acc?.byBucket, bt.byBucket)}
          />
          <p className="muted small">
            Plus le bus est loin, plus il est difficile de prévoir son arrivée : comparez les modèles à attente égale.
          </p>
          <CompareSection
            metric={metric} title="Selon l'heure de la journée (dernières 24 h)" keyLabel="Heure"
            label={(k) => `${Number(k)} h`} rows={rolling24h(merge(acc24?.byHour, bt24?.byHour))}
          />
          <CompareSection metric={metric} title="Par ligne" keyLabel="Ligne" label={(k) => k} rows={merge(acc?.byLigne, bt.byLigne)} />
        </>
      )}

      {stats?.bikeMl && <BikeSection ml={stats.bikeMl} />}

      <details className="card">
        <summary><h3>Données collectées</h3></summary>
        {stats && (
          <>
            <p className="muted small">
              Ce que l'enregistreur a récupéré : positions GPS des bus, annonces lues aux arrêts, et passages aux
              arrêts déduits des positions (ce qui sert de « vérité » ci-dessus).
            </p>
            <div className="cards">
              <section className="card kpi"><b>{fmt(stats.totals.positions)}</b><span>positions GPS</span></section>
              <section className="card kpi"><b>{fmt(stats.totals.passages)}</b><span>annonces aux arrêts</span></section>
              <section className="card kpi"><b>{fmt(stats.totals.arrivals)}</b><span>passages détectés</span></section>
              <section className="card kpi"><b>{stats.last ? dateTime(stats.last) : "–"}</b><span>dernier relevé</span></section>
            </div>
            <div className="cards two">
              <section>
                <h4>Par jour</h4>
                <table>
                  <thead><tr><th>Jour</th><th>Positions</th><th>Annonces</th><th>Passages</th></tr></thead>
                  <tbody>
                    {daysList.map((d) => (
                      <tr key={d}><td>{d}</td><td>{fmt(count("positions", d))}</td><td>{fmt(count("passages", d))}</td><td>{fmt(count("arrivals", d))}</td></tr>
                    ))}
                  </tbody>
                </table>
              </section>
              <section>
                <h4>Interruptions de collecte (&gt; 5 min)</h4>
                {stats.gaps.length === 0 ? <p className="muted">Aucune.</p> : (
                  <ul className="gaps">
                    {stats.gaps.map((g) => <li key={g.from}>{dateTime(g.from)} → {dateTime(g.to)}</li>)}
                  </ul>
                )}
              </section>
            </div>
          </>
        )}
      </details>
    </div>
  );
}
