import { useState } from "react";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { type Accuracy, type Backtest, type BacktestRow, dateTime, type Group, type Stats, type Summary, usePoll } from "./api.ts";

const fmt = (n: number) => n.toLocaleString("fr-FR", { maximumFractionDigits: 1 });
const signed = (n: number) => (Math.abs(n) < 0.05 ? "0" : `${n > 0 ? "+" : ""}${fmt(n)}`);
const OPTYMO = "#9aa3b2";
const OURS = "#3b7dd8";

type Metric = "median" | "p90" | "bias";
const METRICS: { key: Metric; label: string; help: string }[] = [
  { key: "median", label: "Erreur habituelle", help: "La moitié des prévisions se trompent de moins que ça (médiane de l'écart, en minutes)." },
  { key: "p90", label: "Erreur dans 9 cas sur 10", help: "90 % des prévisions se trompent de moins que ça : c'est le « pire cas courant »." },
  { key: "bias", label: "Biais", help: "Écart moyen avec son signe : positif, le bus passe plus tard que prévu ; négatif, plus tôt." },
];
// Plus petit = meilleur ; pour le biais, c'est l'écart à zéro qui compte. Arrondi comme affiché : pas de vainqueur à égalité visible.
const score = (s: Summary, m: Metric) => (s ? Math.abs(Math.round(s[m] * 10)) : Infinity);

type Row = { key: string; optymo: Summary; ours: Summary };

/** Associe les groupes Optymo et Optymouais de même clé (délai, heure, ligne). */
function merge(optymo: Group[] = [], ours: BacktestRow[] = []): Row[] {
  const keys = [...new Set([...optymo.map((g) => g.key), ...ours.map((r) => r.key)])]
    .sort((a, b) => a.localeCompare(b, "fr", { numeric: true }));
  return keys.map((key) => ({
    key,
    optymo: optymo.find((g) => g.key === key) ?? null,
    ours: ours.find((r) => r.key === key)?.model ?? null,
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
  return <td className={best ? "best" : ""}>{m === "bias" ? signed(s[m]) : fmt(s[m])} min</td>;
}

function CompareSection({ title, keyLabel, label, rows }: {
  title: string; keyLabel: string; label: (k: string) => string; rows: Row[];
}) {
  const [metric, setMetric] = useState<Metric>("median");
  const chart = rows.map((r) => ({ key: label(r.key), Optymo: r.optymo?.[metric], Optymouais: r.ours?.[metric] }));
  return (
    <section className="card">
      <div className="row">
        <h3>{title}</h3>
        <select value={metric} onChange={(e) => setMetric(e.target.value as Metric)} aria-label="Métrique du graphique">
          {METRICS.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
        </select>
      </div>
      {rows.length === 0 ? <p className="muted">Pas encore de données.</p> : (
        <>
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={chart}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="key" />
              <YAxis width={56} tickFormatter={(v) => `${fmt(v)} min`} />
              <Tooltip formatter={(v) => `${fmt(Number(v))} min`} />
              <Legend />
              <Bar dataKey="Optymo" fill={OPTYMO} />
              <Bar dataKey="Optymouais" fill={OURS} />
            </BarChart>
          </ResponsiveContainer>
          <div className="scroll-x">
            <table className="compare">
              <thead>
                <tr>
                  <th rowSpan={2}>{keyLabel}</th>
                  {METRICS.map((m) => <th key={m.key} colSpan={2} title={m.help}>{m.label}</th>)}
                  <th colSpan={2}>Prévisions évaluées</th>
                </tr>
                <tr>{[...METRICS, null].flatMap((_, i) => [<th key={`o${i}`}>Optymo</th>, <th key={`m${i}`}>Optymouais</th>])}</tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.key}>
                    <td>{label(r.key)}</td>
                    {METRICS.map((m) => {
                      const [o, y] = [score(r.optymo, m.key), score(r.ours, m.key)];
                      return [
                        <Value key={`o${m.key}`} s={r.optymo} m={m.key} best={o < y} />,
                        <Value key={`m${m.key}`} s={r.ours} m={m.key} best={y < o} />,
                      ];
                    })}
                    <td>{r.optymo ? fmt(r.optymo.n) : "–"}</td>
                    <td>{r.ours ? fmt(r.ours.n) : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function Overview({ optymo, ours, baseline }: { optymo: Summary; ours: Summary; baseline: Summary }) {
  return (
    <div className="cards">
      {METRICS.map((m) => {
        const [o, y] = [score(optymo, m.key), score(ours, m.key)];
        const show = (s: Summary) => (s ? `${m.key === "bias" ? signed(s[m.key]) : fmt(s[m.key])} min` : "–");
        return (
          <section key={m.key} className="card versus">
            <h3>{m.label}</h3>
            <div className="versus-values">
              <div className={o < y ? "best" : ""}><b>{show(optymo)}</b><span>Optymo</span></div>
              <div className={y < o ? "best" : ""}><b>{show(ours)}</b><span>Optymouais</span></div>
            </div>
            <p className="muted small">{m.help}</p>
            {m.key !== "bias" && baseline && (
              <p className="muted small">Référence naïve (distance ÷ 18 km/h) : {fmt(baseline[m.key])} min.</p>
            )}
          </section>
        );
      })}
      <section className="card versus">
        <h3>Prévisions évaluées</h3>
        <div className="versus-values">
          <div><b>{optymo ? fmt(optymo.n) : "–"}</b><span>Optymo</span></div>
          <div><b>{ours ? fmt(ours.n) : "–"}</b><span>Optymouais</span></div>
        </div>
        <p className="muted small">
          Optymo est relevé toutes les 2 min par arrêt, la position des bus toutes les 30 s : Optymouais a donc plus de
          prévisions pour les mêmes passages.
        </p>
      </section>
    </div>
  );
}

export default function DataView() {
  const [days, setDays] = useState(7);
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
        </ul>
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
          <Overview optymo={acc?.overall ?? null} ours={bt.overall.model} baseline={bt.overall.baseline} />
          <CompareSection
            title="Selon l'attente réelle" keyLabel="Attente"
            label={(k) => `${k.replace("-", " à ")} min`} rows={merge(acc?.byBucket, bt.byBucket)}
          />
          <p className="muted small">
            Plus le bus est loin, plus il est difficile de prévoir son arrivée : comparez les modèles à attente égale.
          </p>
          <CompareSection
            title="Selon l'heure de la journée (dernières 24 h)" keyLabel="Heure"
            label={(k) => `${Number(k)} h`} rows={rolling24h(merge(acc24?.byHour, bt24?.byHour))}
          />
          <CompareSection title="Par ligne" keyLabel="Ligne" label={(k) => k} rows={merge(acc?.byLigne, bt.byLigne)} />
        </>
      )}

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
