import { useEffect, useRef, useState } from "react";
import { type BikeDefect, dateTime, HttpError, postJson, usePoll } from "../lib/api.ts";
import { go, href } from "../lib/route.ts";
import BikeScanner from "./BikeScanner.tsx";
import { card, Icon, primary, secondary, textLink } from "./ui.tsx";

const BIKE_RE = /^[\w-]{1,12}$/;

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

const sendMessage = (e: unknown) =>
  e instanceof HttpError && e.status === 429
    ? "Trop de signalements. Réessayez dans 15 min."
    : "Envoi impossible. Vérifiez votre connexion et réessayez.";

/** Signalement : on donne le numéro du vélo, puis on voit et on complète ses défauts. */
export default function DefectReport({ bike }: { bike: string | null }) {
  const [input, setInput] = useState("");
  const [scanning, setScanning] = useState(false);
  const value = input.trim();
  const valid = BIKE_RE.test(value);
  const wrong = value !== "" && !valid;

  if (bike && BIKE_RE.test(bike)) return <Defects key={bike} bike={bike} />;
  return (
    <form className={card} onSubmit={(e) => { e.preventDefault(); if (valid) go("velos", "signaler", value); }}>
      <h2 className="text-2xl">Quel vélo a un problème ?</h2>
      <p className="mt-1 text-ardoise">Vous verrez ce qui est déjà signalé et pourrez ajouter un défaut.</p>
      <label htmlFor="bike-no" className="mt-5 mb-1.5 block font-semibold">Numéro inscrit sous le QR code</label>
      <div className="flex gap-2">
        {/* shortcut: clavier numérique, suppose des numéros sans lettres ; retirer inputMode sinon. */}
        <input id="bike-no" value={input} onChange={(e) => setInput(e.target.value)} placeholder="116022"
          inputMode="numeric" autoComplete="off" enterKeyHint="go"
          aria-invalid={wrong} aria-describedby="bike-no-hint"
          className="h-12 w-40 min-w-0 rounded-md border border-trait px-3 font-display text-2xl font-semibold placeholder:text-ardoise/60 aria-invalid:border-vide" />
        <button className={primary} disabled={!valid}>Voir ce vélo</button>
      </div>
      <p id="bike-no-hint" className="mt-1.5 min-h-6 text-sm text-vide">
        {wrong && "Lettres et chiffres uniquement, 12 caractères au plus."}
      </p>
      {/* Absent hors HTTPS : le navigateur n'y donne pas la caméra. */}
      {"mediaDevices" in navigator && (
        <button type="button" className={`${secondary} w-full sm:w-auto`} onClick={() => setScanning(true)}>
          <Icon name="scanner" />Scanner le QR code
        </button>
      )}
      {scanning && (
        <BikeScanner onClose={() => setScanning(false)}
          onFound={(found) => { setScanning(false); go("velos", "signaler", found); }} />
      )}
    </form>
  );
}

function Defects({ bike }: { bike: string }) {
  const [busy, setBusy] = useState(false);
  // Où afficher l'erreur d'envoi : le formulaire d'ajout ou la carte d'un défaut.
  const [sendError, setSendError] = useState<{ at: "add" | number; msg: string } | null>(null);
  const [notice, setNotice] = useState<{ id: number; text: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [votes, setVotes] = useState<Votes>(loadVotes);
  const { data, error, reload } = usePoll<BikeDefect[]>(`/api/bike-defects/${encodeURIComponent(bike)}`);
  const open = (data ?? []).filter((d) => !d.isFixed);
  const empty = data?.length === 0;

  // Après un envoi, amène la carte concernée à l'écran (utile en mobile, le formulaire vient de se fermer).
  useEffect(() => {
    if (notice) document.getElementById(`defect-${notice.id}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [notice, data]);

  const remember = (id: number, present: boolean) => {
    const next = { ...votes, ...loadVotes(), [id]: present };
    try {
      localStorage.setItem(VOTES_KEY, JSON.stringify(next));
    } catch {
      // Stockage refusé : le vote est déjà enregistré par le serveur, on ne le retient que le temps de la visite.
    }
    setVotes(next);
  };
  const send = (at: "add" | number, path: string, body: unknown, done: (res: { id?: number }) => void) => {
    setBusy(true);
    setSendError(null);
    setNotice(null);
    postJson<{ id?: number }>(path, body)
      .then((res) => { done(res); reload(); })
      .catch((e) => setSendError({ at, msg: sendMessage(e) }))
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
    <div className="space-y-4">
      <header className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h2 className="text-3xl">Vélo n° {bike}</h2>
        <a className={`${textLink} inline-flex min-h-11 items-center`} href={href("velos", "signaler")}>Changer de vélo</a>
      </header>
      {error && <p className="text-vide" role="alert">Impossible de charger les défauts de ce vélo. Vérifiez votre connexion, puis rechargez la page.</p>}

      <p className="font-semibold text-bien empty:hidden" role="status">{notice?.text}</p>
      {empty && <p className="text-ardoise">Aucun défaut signalé pour ce vélo : cela ne veut pas dire qu'il est en bon état.</p>}
      {!empty && data && <h3 className="text-xl">Défauts déjà signalés</h3>}
      <ul className="space-y-3 empty:hidden">
        {data?.map((d) => (
          <li key={d.id} id={`defect-${d.id}`} className={`${card} ${notice?.id === d.id ? "ring-2 ring-azur-600" : ""}`}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <b className="text-lg font-semibold">{d.label}</b>
              <span className={`rounded px-2 py-0.5 text-sm font-semibold ${d.isFixed ? "bg-bien/15 text-bien-900" : "bg-or/30 text-or-900"}`}>{d.isFixed ? "Réparé" : "À réparer"}</span>
            </div>
            <p className="mt-0.5 text-sm text-ardoise">
              Signalé le {dateTime(d.created_at)}. Toujours là : {d.present}, réparé : {d.fixed}.
            </p>
            {d.id in votes
              ? (
                <p className="mt-3 flex items-center gap-1.5 text-sm font-semibold text-bien">
                  <Icon name="check" className="size-4" />Votre réponse : {votes[d.id] ? "toujours là" : "réparé"}
                </p>
              )
              : (
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <span className="col-span-2 text-sm">{d.isFixed ? "Le défaut est revenu ?" : "Ce défaut est-il toujours là ?"}</span>
                  <button className={secondary} disabled={busy} onClick={() => vote(d.id, true)}>Toujours là</button>
                  <button className={secondary} disabled={busy} onClick={() => vote(d.id, false)}>Réparé</button>
                </div>
              )}
            {sendError?.at === d.id && <p className="mt-2 text-sm text-vide" role="alert">{sendError.msg}</p>}
          </li>
        ))}
      </ul>

      {(adding || empty) && (
        <AddDefect busy={busy} open={open} votes={votes} onReport={report}
          error={sendError?.at === "add" ? sendError.msg : null}
          onCancel={empty ? undefined : () => { setAdding(false); setSendError(null); }} />
      )}
      {!adding && !empty && data && (
        <button className={`${primary} w-full sm:w-auto`} onClick={() => { setAdding(true); setNotice(null); }}>Signaler un autre défaut</button>
      )}
    </div>
  );
}

const grid = "grid gap-2 sm:grid-cols-2";
const choice =
  "min-h-13 rounded-md border border-trait px-3 py-2 text-left font-medium hover:border-azur-600 hover:bg-azur-50 disabled:border-transparent disabled:bg-brume disabled:text-ardoise";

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
    <div className={grid}>
      {items.map((x) => <button key={x} className={choice} onClick={() => pick(x)}>{x}</button>)}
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
    <div className={card}>
      <h3 ref={head} tabIndex={-1} className="mb-3 text-xl">{title}</h3>

      {step === "pick" && (
        <div className={grid}>
          {COMMON.map((x) => {
            const dup = open.find((d) => d.label === x);
            const mine = dup !== undefined && dup.id in votes;
            return (
              <button key={x} className={choice} disabled={mine} onClick={() => setCommon(x)}>
                {x}
                {dup && <span className="block text-sm text-or-700">{mine ? "Déjà signalé par vous" : "Déjà signalé"}</span>}
              </button>
            );
          })}
          <button className={`${choice} border-dashed text-azur-700`} onClick={() => setOther(true)}>Autre problème…</button>
        </div>
      )}
      {step === "zone" && choices(Object.keys(TREE), setZone)}
      {step === "part" && choices(TREE[zone!], setPart)}
      {step === "symptom" && choices(SYMPTOMS, setSymptom)}

      {step === "recap" && (
        <>
          <div className="rounded-md bg-brume p-3">
            <b className="font-semibold">{label}</b>
            {existing && (
              <p className="mt-1 text-sm text-ardoise">
                Déjà signalé ({existing.present} « toujours là »). Votre envoi confirmera ce défaut.
              </p>
            )}
          </div>
          {!known && (
            <div className="mt-4">
              <label htmlFor="defect-text" className="mb-1.5 block font-semibold">Précisions {needsText ? "(obligatoire)" : "(facultatif)"}</label>
              <textarea id="defect-text" className="w-full rounded-md border border-trait px-3 py-2 placeholder:text-ardoise" value={text} maxLength={200} rows={3} required={needsText}
                onChange={(e) => setText(e.target.value)} placeholder="Le garde-boue frotte sur le pneu dans les virages" />
            </div>
          )}
        </>
      )}

      {error && <p className="mt-3 text-vide" role="alert">{error}</p>}
      <div className="mt-4 flex items-center justify-between gap-2">
        {step === "pick"
          ? onCancel && <button className={`${textLink} min-h-11`} onClick={onCancel}>Annuler</button>
          : <button className="flex min-h-11 items-center gap-1 font-semibold text-azur-700" onClick={back}><Icon name="back" />Retour</button>}
        {step === "recap" && (
          <button className={primary} disabled={busy || (needsText && !text.trim())} onClick={() => onReport(label!)}>
            {busy ? "Envoi…" : existing ? "Confirmer ce défaut" : "Envoyer le signalement"}
          </button>
        )}
      </div>
    </div>
  );
}
