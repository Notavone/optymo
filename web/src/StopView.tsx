import { useEffect, useState } from "react";
import { announcementsOf } from "../../accuracy.ts";
import { Badge } from "./App.tsx";
import { type Passage, type Prediction, type Stop, time, usePoll } from "./api.ts";

const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const at = (s: string | null | undefined) => (s ? Date.parse(s) : Infinity);

// Associe chaque annonce Optymo à notre estimation du même bus, par ligne et destination, comme le serveur
// (`announcementsOf` : alignement dans l'ordre). Optymo omet parfois un bus en service ou le retire de sa liste avant
// son passage : nos estimations sans annonce, et les annonces sans estimation, gardent leur propre ligne.
function pair(passages: Passage[], preds: Prediction[]) {
  const key = (ligne: string, dest: string) => `${ligne}|${norm(dest)}`;
  const free = new Set(passages);
  const rows: { o?: Passage; m?: Prediction }[] = [];
  for (const k of new Set(preds.map((m) => key(m.ligne, m.course)))) {
    const ms = preds.filter((m) => key(m.ligne, m.course) === k);
    const os = passages.filter((o) => o.eta_at && key(o.ligne, o.destination) === k);
    announcementsOf(os.map((o) => at(o.eta_at)), ms.map((m) => at(m.eta_at)), Date.now()).forEach((e, i) => {
      const o = os.find((o) => free.has(o) && at(o.eta_at) === e);
      if (o) free.delete(o);
      rows.push({ o, m: ms[i] });
    });
  }
  rows.push(...[...free].map((o) => ({ o })));
  return rows.sort((a, b) => at(a.o?.eta_at ?? a.m?.eta_at) - at(b.o?.eta_at ?? b.m?.eta_at));
}

type Props ={ code: string | null; onSelect: (code: string) => void; colors: Record<string, string> };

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
  // usePoll relance ses requêtes toutes les 30 s depuis le choix de l'arrêt : le compte à rebours suit ce rythme.
  const [since, setSince] = useState(Date.now());
  const [now, setNow] = useState(Date.now());
  useEffect(() => setSince(Date.now()), [code]);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const left = 30 - Math.floor(((now - since) / 1000) % 30);
  const current = stops?.find((s) => s.code === code);
  const rows = pair(data?.passages ?? [], ours?.predictions ?? []);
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
          {rows.length === 0 && data && ours && <p className="muted">Aucun passage annoncé.</p>}
          {rows.length > 0 && (
            <table className="passages">
              <thead>
                <tr><th>Ligne</th><th>Destination</th><th className="eta">Optymo</th><th className="eta">Optymouais</th></tr>
              </thead>
              <tbody>
                {rows.map(({ o, m }) => (
                  <tr key={o ? `o${o.rank}` : `m${m!.pupitre}`}>
                    <td><Badge ligne={(o ?? m)!.ligne} colors={colors} /></td>
                    <td>
                      {o?.destination ?? m!.course}
                      {m && <span className="muted small"> · véhicule {m.pupitre}{m.from_optymo && " · à l'arrêt"}</span>}
                    </td>
                    <td className="eta">{o?.raw ?? "—"}</td>
                    <td className="eta" title={m && (m.from_optymo ? "Bus à l'arrêt : heure reprise de l'annonce Optymo" : `${Math.round(m.learned * 100)} % du trajet estimé à partir de l'historique`)}>
                      {!m ? "—" : m.minutes === 0 ? "A l'approche" : `${m.minutes} min`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {data && <p className="muted small">Annonces Optymo mises à jour à {time(data.fetched_at)} · prochaine actualisation dans {left} s</p>}
          <p className="muted small">
            Optymouais (notre estimation, GPS) ne couvre que les bus déjà en route vers l'arrêt ; les départs à venir du terminus n'apparaissent que chez Optymo.
          </p>
        </>
      )}
    </div>
  );
}
