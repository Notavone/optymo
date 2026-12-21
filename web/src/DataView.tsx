import { useState } from "react";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { type Accuracy, type Backtest, dateTime, type Group, type Stats, type Summary, usePoll } from "./api.ts";

const fmt = (n: number) => n.toLocaleString("fr-FR", { maximumFractionDigits: 1 });

function ErrorChart({ title, data }: { title: string; data: Group[] }) {
  return (
    <section className="card">
      <h3>{title}</h3>
      {data.length === 0 ? <p className="muted">Pas encore de données.</p> : (
        <ResponsiveContainer width="100%" height={220}>
          <BarChart data={data}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="key" />
            <YAxis unit=" min" width={56} />
            <Tooltip formatter={(v) => `${fmt(Number(v))} min`} />
            <Legend />
            <Bar dataKey="median" name="Erreur médiane" fill="#3b7dd8" />
            <Bar dataKey="p90" name="Erreur 90 %" fill="#a9c5ee" />
          </BarChart>
        </ResponsiveContainer>
      )}
    </section>
  );
}

function Comparison({ bt, acc }: { bt: NonNullable<Backtest>; acc: Accuracy | null }) {
  const rows = bt.buckets.map((b) => {
    const optymo: Summary = acc?.byBucket.find((g) => g.key === b.key) ?? null;
    return { key: b.key, optymo, model: b.model, baseline: b.baseline };
  });
  const cell = (s: Summary, best: boolean) =>
    s ? <td className={best ? "best" : ""}>{fmt(s.median)} / {fmt(s.p90)} <span className="muted small">({fmt(s.n)})</span></td>
      : <td className="muted">–</td>;
  const chart = rows.map((r) => ({ key: r.key, Optymo: r.optymo?.median, "Notre modèle": r.model?.median, "Base distance/vitesse": r.baseline?.median }));
  return (
    <section className="card">
      <p className="muted">
        Modèle entraîné sur {fmt(bt.trainSegments)} trajets entre arrêts jusqu'au {dateTime(bt.split)}, testé ensuite sur{" "}
        {fmt(bt.testArrivals)} passages réels jusqu'au {dateTime(bt.to)}. Erreur absolue médiane / 90 % en minutes (nombre de prévisions).
      </p>
      <table className="compare">
        <thead><tr><th>Délai prévu (min)</th><th>Optymo</th><th>Notre modèle</th><th>Base distance/vitesse</th></tr></thead>
        <tbody>
          {rows.map((r) => {
            const meds = [r.optymo, r.model, r.baseline].map((s) => s?.median ?? Infinity);
            const best = Math.min(...meds);
            return (
              <tr key={r.key}>
                <td>{r.key}</td>
                {cell(r.optymo, meds[0] === best)}
                {cell(r.model, meds[1] === best)}
                {cell(r.baseline, meds[2] === best)}
              </tr>
            );
          })}
        </tbody>
      </table>
      <ResponsiveContainer width="100%" height={220}>
        <BarChart data={chart}>
          <CartesianGrid strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="key" />
          <YAxis unit=" min" width={56} />
          <Tooltip formatter={(v) => `${fmt(Number(v))} min`} />
          <Legend />
          <Bar dataKey="Optymo" fill="#9aa3b2" />
          <Bar dataKey="Notre modèle" fill="#3b7dd8" />
          <Bar dataKey="Base distance/vitesse" fill="#c9d6ea" />
        </BarChart>
      </ResponsiveContainer>
      <p className="muted small">
        Optymo est évalué sur toute la période, notre modèle seulement après la date de coupure. Sur une période courte,
        les longs délais sont peu nombreux et biaisés.
      </p>
    </section>
  );
}

export default function DataView() {
  const [days, setDays] = useState(7);
  const { data: stats } = usePoll<Stats>(`/api/stats?days=${days}`, 60_000);
  const { data: acc, error } = usePoll<Accuracy>(`/api/accuracy?days=${days}`, 5 * 60_000);
  const { data: bt } = usePoll<Backtest>(`/api/model/backtest?days=${days}`, 10 * 60_000);

  const daysList = [...new Set(Object.values(stats?.perDay ?? {}).flat().map((r) => r.day))].sort().reverse();
  const count = (t: keyof Stats["perDay"], d: string) => stats?.perDay[t].find((r) => r.day === d)?.n ?? 0;

  return (
    <div className="panel data">
      <div className="row">
        <h2>Données collectées</h2>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {[1, 7, 14, 30].map((d) => <option key={d} value={d}>{d} jour{d > 1 ? "s" : ""}</option>)}
        </select>
      </div>

      {stats && (
        <div className="cards">
          <section className="card kpi"><b>{fmt(stats.totals.positions)}</b><span>positions</span></section>
          <section className="card kpi"><b>{fmt(stats.totals.passages)}</b><span>annonces aux arrêts</span></section>
          <section className="card kpi"><b>{fmt(stats.totals.arrivals)}</b><span>passages détectés</span></section>
          <section className="card kpi">
            <b>{stats.last ? dateTime(stats.last) : "–"}</b><span>dernier relevé</span>
          </section>
        </div>
      )}

      {stats && (
        <div className="cards two">
          <section className="card">
            <h3>Par jour</h3>
            <table>
              <thead><tr><th>Jour</th><th>Positions</th><th>Annonces</th><th>Passages</th></tr></thead>
              <tbody>
                {daysList.map((d) => (
                  <tr key={d}><td>{d}</td><td>{fmt(count("positions", d))}</td><td>{fmt(count("passages", d))}</td><td>{fmt(count("arrivals", d))}</td></tr>
                ))}
              </tbody>
            </table>
          </section>
          <section className="card">
            <h3>Interruptions de collecte (&gt; 5 min)</h3>
            {stats.gaps.length === 0 ? <p className="muted">Aucune.</p> : (
              <ul className="gaps">
                {stats.gaps.map((g) => <li key={g.from}>{dateTime(g.from)} → {dateTime(g.to)}</li>)}
              </ul>
            )}
          </section>
        </div>
      )}

      <h2>Notre modèle face à Optymo</h2>
      {bt ? <Comparison bt={bt} acc={acc} /> : <p className="muted">Pas encore assez de passages détectés.</p>}

      <h2>Précision des annonces Optymo</h2>
      {error && <p className="error">{error}</p>}
      {acc && (
        <p className="muted">
          Écart entre l'heure annoncée et le passage détecté par GPS. {fmt(acc.matched)} annonces sur{" "}
          {fmt(acc.predictions)} rapprochées d'un passage réel.
        </p>
      )}
      {acc && (
        <>
          <ErrorChart title="Selon le délai annoncé (min)" data={acc.byBucket} />
          <ErrorChart title="Selon l'heure de la journée" data={acc.byHour} />
          <section className="card">
            <h3>Par ligne</h3>
            <table>
              <thead><tr><th>Ligne</th><th>Annonces</th><th>Médiane</th><th>90 %</th><th>Biais moyen</th></tr></thead>
              <tbody>
                {acc.byLigne.map((g) => (
                  <tr key={g.key}><td>{g.key}</td><td>{fmt(g.n)}</td><td>{fmt(g.median)} min</td><td>{fmt(g.p90)} min</td>
                    <td>{g.bias > 0 ? "+" : ""}{fmt(g.bias)} min</td></tr>
                ))}
              </tbody>
            </table>
            <p className="muted small">Biais positif : le bus arrive plus tard qu'annoncé.</p>
          </section>
        </>
      )}
    </div>
  );
}
