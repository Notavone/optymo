import { useEffect, useRef, useState } from "react";
import { type BikeDefect, dateTime, postJson, usePoll } from "./api.ts";

const COMMON = [
  "Selle qui descend toute seule", "Frein avant ne fonctionne pas", "Frein arrière ne fonctionne pas",
  "Frein qui frotte sur la roue", "Assistance électrique ne fonctionne pas", "Pneu crevé ou dégonflé",
  "Chaîne qui saute ou déraille", "Éclairage ne fonctionne pas", "Sonnette ne fonctionne pas", "Béquille cassée",
  "Écran ou batterie ne fonctionne pas", "Le vélo ne se déverrouille pas", "Le vélo ne se verrouille pas",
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

// Un parcours guidé qui décrit un défaut courant reprend son libellé, pour qu'il compte comme un vote sur le même défaut.
const ALIASES: Record<string, string> = {
  "Avant › Frein : Ne fonctionne pas": "Frein avant ne fonctionne pas",
  "Arrière › Frein : Ne fonctionne pas": "Frein arrière ne fonctionne pas",
  "Avant › Frein : Bloqué": "Frein qui frotte sur la roue",
  "Arrière › Frein : Bloqué": "Frein qui frotte sur la roue",
  "Électrique › Moteur : Ne fonctionne pas": "Assistance électrique ne fonctionne pas",
  "Cadre et pédalier › Chaîne : Desserré ou a du jeu": "Chaîne qui saute ou déraille",
  "Avant › Phare : Ne fonctionne pas": "Éclairage ne fonctionne pas",
  "Arrière › Feu arrière : Ne fonctionne pas": "Éclairage ne fonctionne pas",
  "Guidon et commandes › Sonnette : Ne fonctionne pas": "Sonnette ne fonctionne pas",
  "Arrière › Béquille : Cassé": "Béquille cassée",
  "Selle › Tige de selle : Desserré ou a du jeu": "Selle qui descend toute seule",
  "Selle › Serrage de la selle : Desserré ou a du jeu": "Selle qui descend toute seule",
  "Électrique › Batterie : Ne fonctionne pas": "Écran ou batterie ne fonctionne pas",
  "Électrique › Écran : Ne fonctionne pas": "Écran ou batterie ne fonctionne pas",
  "Guidon et commandes › Écran : Ne fonctionne pas": "Écran ou batterie ne fonctionne pas",
};

// shortcut: un seul vote par défaut et par appareil (localStorage), contournable ; passer à un identifiant côté serveur en cas d'abus.
const VOTES_KEY = "optymo-bike-votes";
type Votes = Record<number, boolean>;
const loadVotes = (): Votes => {
  try {
    return JSON.parse(localStorage.getItem(VOTES_KEY) ?? "{}");
  } catch {
    return {};
  }
};

const SEND_ERROR = "Envoi impossible. Vérifiez votre connexion et réessayez.";

type Props = { bike: string | null; onBike: (bike: string | null) => void };

export default function BikeView({ bike, onBike }: Props) {
  const [input, setInput] = useState("");
  const valid = /^[\w-]{1,12}$/.test(input.trim());

  if (!bike) {
    return (
      <div className="panel bike-panel">
        <h2>Signaler un problème de vélo</h2>
        <form className="search" onSubmit={(e) => { e.preventDefault(); if (valid) { onBike(input.trim()); setInput(""); } }}>
          <label htmlFor="bike-no">Numéro du vélo (inscrit sur le cadre)</label>
          <div className="inline">
            {/* shortcut: clavier numérique, suppose des numéros sans lettres ; retirer inputMode sinon. */}
            <input id="bike-no" value={input} onChange={(e) => setInput(e.target.value)} placeholder="ex. 1042"
              inputMode="numeric" autoComplete="off" enterKeyHint="go" autoFocus
              aria-invalid={input.trim() !== "" && !valid} aria-describedby="bike-no-hint" />
            <button className="primary" disabled={!valid}>Valider</button>
          </div>
          <span id="bike-no-hint" className={input.trim() && !valid ? "hint error" : "hint"}>
            {input.trim() && !valid ? "Lettres et chiffres uniquement, 12 caractères au plus." : ""}
          </span>
        </form>
      </div>
    );
  }
  return <Defects key={bike} bike={bike} onChange={() => onBike(null)} />;
}

function Defects({ bike, onChange }: { bike: string; onChange: () => void }) {
  const [rev, setRev] = useState(0);
  const [busy, setBusy] = useState(false);
  // Où afficher l'erreur d'envoi : le formulaire d'ajout ou la carte d'un défaut.
  const [sendError, setSendError] = useState<{ at: "add" | number; msg: string } | null>(null);
  const [notice, setNotice] = useState<{ id: number; text: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [votes, setVotes] = useState<Votes>(loadVotes);
  const url = `/api/bike-defects/${encodeURIComponent(bike)}?r=${rev}`;
  const { data, error } = usePoll<BikeDefect[]>(url);
  const open = (data ?? []).filter((d) => !d.isFixed);
  const empty = data?.length === 0;

  // Après un envoi, amène la carte concernée à l'écran (utile en mobile, le formulaire vient de se fermer).
  useEffect(() => {
    if (notice) document.getElementById(`defect-${notice.id}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [notice, data]);

  const remember = (id: number, present: boolean) => {
    const next = { ...loadVotes(), [id]: present };
    localStorage.setItem(VOTES_KEY, JSON.stringify(next));
    setVotes(next);
  };
  const send = (at: "add" | number, path: string, body: unknown, done: (res: { id?: number }) => void) => {
    setBusy(true);
    setSendError(null);
    setNotice(null);
    postJson<{ id?: number }>(path, body)
      .then((res) => { done(res); setRev((r) => r + 1); })
      .catch(() => setSendError({ at, msg: SEND_ERROR }))
      .finally(() => setBusy(false));
  };
  const report = (label: string) =>
    send("add", `/api/bike-defects/${encodeURIComponent(bike)}`, { label }, ({ id }) => {
      setAdding(false);
      if (id === undefined) return;
      remember(id, true);
      setNotice({ id, text: "Merci ! Votre signalement a été enregistré." });
    });
  const vote = (id: number, present: boolean) =>
    send(id, `/api/bike-defects/vote/${id}`, { present }, () => {
      remember(id, present);
      setNotice({ id, text: "Merci, votre vote a été pris en compte." });
    });

  return (
    <div className="panel bike-panel">
      <div className="bike-head">
        <h2>Vélo n° {bike}</h2>
        <button className="link" onClick={onChange}>Changer de vélo</button>
      </div>
      {error && <p className="error" role="alert">Impossible de charger les défauts de ce vélo.</p>}

      <h3>Défauts déjà signalés</h3>
      <p className="notice" role="status">{notice?.text}</p>
      {empty && <p className="muted">Aucun défaut signalé pour ce vélo.</p>}
      <ul className="defects">
        {data?.map((d) => (
          <li key={d.id} id={`defect-${d.id}`} className={notice?.id === d.id ? "card flash" : "card"}>
            <div className="defect-head">
              <span className={d.isFixed ? "status fixed" : "status open"}>{d.isFixed ? "Réparé" : "À réparer"}</span>
              <b>{d.label}</b>
            </div>
            <div className="muted small">
              Signalé le {dateTime(d.created_at)} · {d.present} « toujours là » · {d.fixed} « réparé »
            </div>
            {d.id in votes
              ? <p className="small voted">✓ Vous avez indiqué : {votes[d.id] ? "toujours là" : "réparé"}</p>
              : (
                <div className="vote">
                  <span className="small">{d.isFixed ? "Le défaut est revenu ?" : "Ce défaut est-il toujours là ?"}</span>
                  <button disabled={busy} onClick={() => vote(d.id, true)}>Toujours là</button>
                  <button disabled={busy} onClick={() => vote(d.id, false)}>Réparé</button>
                </div>
              )}
            {sendError?.at === d.id && <p className="error small" role="alert">{sendError.msg}</p>}
          </li>
        ))}
      </ul>

      {(adding || empty) && (
        <AddDefect busy={busy} open={open} votes={votes} onReport={report}
          error={sendError?.at === "add" ? sendError.msg : null}
          onCancel={empty ? undefined : () => { setAdding(false); setSendError(null); }} />
      )}
      {!adding && !empty && data && (
        <button className="primary" onClick={() => { setAdding(true); setNotice(null); }}>Signaler un autre défaut</button>
      )}
    </div>
  );
}

type AddProps = {
  busy: boolean;
  open: BikeDefect[];
  votes: Votes;
  error: string | null;
  onReport: (label: string) => void;
  onCancel?: () => void;
};

function AddDefect({ busy, open, votes, error, onReport, onCancel }: AddProps) {
  // Étapes : liste courante (`common`), ou parcours guidé (`other`) zone → pièce → symptôme, puis récapitulatif.
  const [common, setCommon] = useState<string | null>(null);
  const [other, setOther] = useState(false);
  const [zone, setZone] = useState<string | null>(null);
  const [part, setPart] = useState<string | null>(null);
  const [symptom, setSymptom] = useState<string | null>(null);
  const [text, setText] = useState("");
  const head = useRef<HTMLHeadingElement>(null);

  const path = symptom ? `${zone} › ${part} : ${symptom}` : null;
  const known = common ?? (path && ALIASES[path]) ?? null;
  const label = known ??
    (path ? `${zone} › ${part} : ${symptom!.toLowerCase()}${text.trim() ? ` — ${text.trim()}` : ""}` : null);
  const needsText = !known && symptom === "Autre";
  const existing = label ? open.find((d) => d.label === label) : undefined;
  const step = label ? "recap" : !other ? "pick" : !zone ? "zone" : !part ? "part" : "symptom";

  // Annonce chaque nouvelle étape aux lecteurs d'écran et ramène le clavier en haut du formulaire.
  useEffect(() => head.current?.focus(), [step]);

  const back = () => {
    if (common) setCommon(null);
    else if (symptom) setSymptom(null);
    else if (part) setPart(null);
    else if (zone) setZone(null);
    else setOther(false);
  };
  const choices = (items: string[], pick: (v: string) => void) => (
    <div className="choices">
      {items.map((x) => <button key={x} onClick={() => pick(x)}>{x}</button>)}
    </div>
  );
  const title = {
    pick: "Quel est le problème ?",
    zone: "Où se trouve le problème ?",
    part: `${zone} : quelle pièce ?`,
    symptom: `${zone} › ${part} : que se passe-t-il ?`,
    recap: "Vérifiez avant d'envoyer",
  }[step];

  return (
    <div className="card add">
      <h3 ref={head} tabIndex={-1}>{title}</h3>

      {step === "pick" && (
        <div className="choices">
          {COMMON.map((x) => {
            const dup = open.find((d) => d.label === x);
            const mine = dup !== undefined && dup.id in votes;
            return (
              <button key={x} disabled={mine} onClick={() => setCommon(x)}>
                {x}
                {dup && <span className="tag">{mine ? "Déjà signalé par vous" : "Déjà signalé"}</span>}
              </button>
            );
          })}
          <button className="other" onClick={() => setOther(true)}>Autre problème…</button>
        </div>
      )}
      {step === "zone" && choices(Object.keys(TREE), setZone)}
      {step === "part" && choices(TREE[zone!], setPart)}
      {step === "symptom" && choices(SYMPTOMS, setSymptom)}

      {step === "recap" && (
        <>
          <div className="recap">
            <b>{label}</b>
            {existing && (
              <p className="small">
                Déjà signalé ({existing.present} « toujours là »). Votre envoi confirmera ce défaut.
              </p>
            )}
          </div>
          {!known && (
            <div className="field">
              <label htmlFor="defect-text">Précisions {needsText ? "(obligatoire)" : "(facultatif)"}</label>
              <textarea id="defect-text" value={text} maxLength={200} rows={3} required={needsText}
                onChange={(e) => setText(e.target.value)} placeholder="ex. le garde-boue frotte sur le pneu dans les virages" />
            </div>
          )}
        </>
      )}

      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions">
        {step === "pick"
          ? onCancel && <button className="link" onClick={onCancel}>Annuler</button>
          : <button className="link" onClick={back}>← Retour</button>}
        {step === "recap" && (
          <button className="primary" disabled={busy || (needsText && !text.trim())} onClick={() => onReport(label!)}>
            {busy ? "Envoi…" : existing ? "Confirmer ce défaut" : "Envoyer le signalement"}
          </button>
        )}
      </div>
    </div>
  );
}
