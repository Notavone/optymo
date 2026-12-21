import { useState } from "react";
import { type BikeDefect, dateTime, postJson, usePoll } from "./api.ts";

const COMMON = [
  "Selle qui descend toute seule", "Frein avant HS", "Frein arrière HS", "Frein qui frotte sur la roue",
  "Assistance électrique HS", "Pneu crevé ou dégonflé", "Chaîne qui saute ou déraille", "Éclairage HS",
  "Sonnette HS", "Béquille cassée", "Écran ou batterie HS",
];

// Parcours guidé pour un défaut hors liste : zone → pièce → symptôme.
const TREE: Record<string, string[]> = {
  "Avant": ["Roue", "Pneu", "Frein", "Garde-boue", "Fourche", "Phare", "Panier"],
  "Arrière": ["Roue", "Pneu", "Frein", "Garde-boue", "Feu arrière", "Porte-bagages", "Béquille"],
  "Guidon et commandes": ["Guidon", "Poignée", "Levier de frein", "Sonnette", "Commande de vitesses", "Écran"],
  "Selle": ["Selle", "Tige de selle", "Serrage de la selle"],
  "Cadre et pédalier": ["Cadre", "Pédale", "Manivelle", "Chaîne", "Carter de chaîne"],
  "Électrique": ["Batterie", "Moteur", "Écran", "Capteur de pédalage", "Câblage"],
};
const SYMPTOMS = ["Fait du bruit", "Cassé", "Desserré ou a du jeu", "Bloqué", "Ne fonctionne pas", "Autre"];

type Props = { bike: string | null; onBike: (bike: string | null) => void };

export default function BikeView({ bike, onBike }: Props) {
  const [input, setInput] = useState("");
  const valid = /^[\w-]{1,12}$/.test(input.trim());

  if (!bike) {
    return (
      <div className="panel">
        <h2>Signaler un problème de vélo</h2>
        <form className="search" onSubmit={(e) => { e.preventDefault(); if (valid) onBike(input.trim()); }}>
          <span>Numéro du vélo (inscrit sur le cadre)</span>
          <div className="inline">
            <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="ex. 1042" autoFocus />
            <button className="primary" disabled={!valid}>Valider</button>
          </div>
        </form>
      </div>
    );
  }
  return <Defects key={bike} bike={bike} onChange={() => onBike(null)} />;
}

function Defects({ bike, onChange }: { bike: string; onChange: () => void }) {
  const [rev, setRev] = useState(0);
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const url = `/api/bike-defects/${encodeURIComponent(bike)}?r=${rev}`;
  const { data, error } = usePoll<BikeDefect[]>(url);

  const send = (path: string, body: unknown) => {
    setBusy(true);
    setSendError(null);
    return postJson(path, body)
      .then(() => { setRev((r) => r + 1); setAdding(false); })
      .catch((e) => setSendError(String(e.message ?? e)))
      .finally(() => setBusy(false));
  };
  const report = (label: string) => send(`/api/bike-defects/${encodeURIComponent(bike)}`, { label });
  const vote = (id: number, present: boolean) => send(`/api/bike-defects/vote/${id}`, { present });

  return (
    <div className="panel">
      <div className="row">
        <h2>Vélo n° {bike}</h2>
        <button className="link" onClick={onChange}>Changer de vélo</button>
      </div>
      {error && <p className="error">{error}</p>}
      {sendError && <p className="error">{sendError}</p>}

      <h3>Défauts déjà signalés</h3>
      {data?.length === 0 && <p className="muted">Aucun défaut signalé pour ce vélo.</p>}
      <ul className="defects">
        {data?.map((d) => (
          <li key={d.id} className={d.isFixed ? "card fixed" : "card"}>
            <div>
              <b>{d.label}</b>
              <div className="muted small">
                {d.isFixed ? "Corrigé" : "Présent"} · signalé le {dateTime(d.created_at)} ·
                {" "}{d.present} « présent » / {d.fixed} « corrigé »
              </div>
            </div>
            <div className="inline">
              <button disabled={busy} onClick={() => vote(d.id, true)}>Encore présent</button>
              <button disabled={busy} onClick={() => vote(d.id, false)}>Corrigé</button>
            </div>
          </li>
        ))}
      </ul>

      {adding
        ? <AddDefect busy={busy} onReport={report} onCancel={() => setAdding(false)} />
        : <button className="primary" onClick={() => setAdding(true)}>Ajouter un défaut</button>}
    </div>
  );
}

function AddDefect({ busy, onReport, onCancel }: { busy: boolean; onReport: (label: string) => void; onCancel: () => void }) {
  // Étapes du parcours guidé ; `other` faux = liste prédéfinie.
  const [other, setOther] = useState(false);
  const [zone, setZone] = useState<string | null>(null);
  const [part, setPart] = useState<string | null>(null);
  const [symptom, setSymptom] = useState<string | null>(null);
  const [text, setText] = useState("");

  const back = () => {
    if (symptom) setSymptom(null);
    else if (part) setPart(null);
    else if (zone) setZone(null);
    else setOther(false);
  };
  const choices = (items: string[], pick: (v: string) => void) => (
    <div className="choices">
      {items.map((x) => <button key={x} disabled={busy} onClick={() => pick(x)}>{x}</button>)}
    </div>
  );

  if (!other) {
    return (
      <div className="card">
        <h3>Quel est le problème ?</h3>
        {choices(COMMON, onReport)}
        <div className="inline">
          <button onClick={() => setOther(true)}>Autre problème…</button>
          <button className="link" onClick={onCancel}>Annuler</button>
        </div>
      </div>
    );
  }

  const label = `${zone} › ${part} : ${symptom?.toLowerCase()}${text.trim() ? ` — ${text.trim()}` : ""}`;
  return (
    <div className="card">
      {!zone && <><h3>Où se trouve le problème ?</h3>{choices(Object.keys(TREE), setZone)}</>}
      {zone && !part && <><h3>{zone} : quelle pièce ?</h3>{choices(TREE[zone], setPart)}</>}
      {part && !symptom && <><h3>{zone} › {part} : que se passe-t-il ?</h3>{choices(SYMPTOMS, setSymptom)}</>}
      {symptom && (
        <>
          <h3>Précisions (facultatif)</h3>
          <textarea value={text} maxLength={200} onChange={(e) => setText(e.target.value)} rows={3}
            placeholder="ex. le garde-boue frotte sur le pneu dans les virages" />
          <p>Récapitulatif : <b>{label}</b></p>
          <button className="primary" disabled={busy} onClick={() => onReport(label)}>Envoyer</button>
        </>
      )}
      <div className="inline">
        <button className="link" onClick={back}>← Retour</button>
        <button className="link" onClick={onCancel}>Annuler</button>
      </div>
    </div>
  );
}
