import { useState } from "react";
import { Badge } from "./App.tsx";
import { type Passage, type Prediction, type Stop, time, usePoll } from "./api.ts";

const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

type Props = { code: string | null; onSelect: (code: string) => void; colors: Record<string, string> };

export default function StopView({ code, onSelect, colors }: Props) {
  const [q, setQ] = useState("");
  const { data: stops } = usePoll<Stop[]>("/api/stops");
  const { data, error } = usePoll<{ fetched_at: string; passages: Passage[] }>(
    code ? `/api/stops/${encodeURIComponent(code)}/passages` : null,
    30_000,
  );
  const { data: ours } = usePoll<{ predictions: Prediction[] }>(
    code ? `/api/stops/${encodeURIComponent(code)}/predictions` : null,
    30_000,
  );
  const current = stops?.find((s) => s.code === code);
  const matches = q ? (stops ?? []).filter((s) => norm(s.nom).includes(norm(q))).slice(0, 8) : [];

  return (
    <div className="panel stop">
      <label className="search">
        <span>Rechercher un arrêt</span>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="ex. République" autoFocus />
      </label>
      {matches.length > 0 && (
        <ul className="matches">
          {matches.map((s) => (
            <li key={s.code}><button onClick={() => { onSelect(s.code); setQ(""); }}>{s.nom}</button></li>
          ))}
        </ul>
      )}

      {!code && <p className="muted">Choisissez un arrêt, ou cliquez sur un arrêt dans la carte.</p>}
      {code && (
        <>
          <h2>{current?.nom ?? code}</h2>
          {error && <p className="error">{error}</p>}
          {data && data.passages.length === 0 && <p className="muted">Aucun passage annoncé.</p>}
          {data && data.passages.length > 0 && (
            <table className="passages">
              <tbody>
                {data.passages.map((p) => (
                  <tr key={p.rank}>
                    <td><Badge ligne={p.ligne} colors={colors} /></td>
                    <td>{p.destination}</td>
                    <td className="eta">{p.raw}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {data && <p className="muted small">Annonces Optymo, mises à jour à {time(data.fetched_at)} · actualisé toutes les 30 s</p>}

          <h3 className="ours-title">Optymouais (notre estimation, GPS des bus en route)</h3>
          {ours && ours.predictions.length === 0 && <p className="muted">Aucun bus en approche détecté.</p>}
          {ours && ours.predictions.length > 0 && (
            <table className="passages">
              <tbody>
                {ours.predictions.map((p) => (
                  <tr key={p.pupitre}>
                    <td><Badge ligne={p.ligne} colors={colors} /></td>
                    <td>
                      {p.course} <span className="muted small">· véhicule {p.pupitre}{p.from_optymo && " · à l'arrêt, horaire Optymo"}</span>
                    </td>
                    <td className="eta" title={p.from_optymo ? "Bus à l'arrêt : heure reprise de l'annonce Optymo" : `${Math.round(p.learned * 100)} % du trajet estimé à partir de l'historique`}>
                      {p.minutes === 0 ? "A l'approche" : `${p.minutes} min`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="muted small">
            Seuls les bus déjà en route vers l'arrêt sont estimés ; les départs à venir du terminus n'apparaissent que chez Optymo.
          </p>
        </>
      )}
    </div>
  );
}
