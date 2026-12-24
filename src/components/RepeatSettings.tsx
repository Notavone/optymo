import { type FormEvent, useEffect, useRef, useState } from "react";
import { modesFor, PLACE_KINDS, type Repeat, type RepeatEnd, type SavedPlaces, type SavedRepeat } from "../../shared/trips.ts";
import { HttpError } from "../lib/api.ts";
import { removeRepeat, saveRepeat, useRepeats, useSavedPlaces, useUsername } from "../lib/favorites.ts";
import { type Found, foundSaved, isPrivatePlace, PLACE_LABELS, placeKey } from "../lib/places.ts";
import { forgetDraft, type RepeatDraft, repeatDraft } from "../lib/trips.ts";
import { MissingForAlerts } from "./FavoriteLines.tsx";
import { failure, PlaceSearch, toSave } from "./PlaceSettings.tsx";
import { ModeOptions, toggleClass, waysOf } from "./TripSearch.tsx";
import { card, primary, secondary } from "./ui.tsx";

const DAYS = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"];
const LONG_DAYS = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
const daysText = (days: number[]) => {
  const key = days.join("");
  return key === "1234567" ? "Tous les jours" : key === "12345" ? "Du lundi au vendredi"
    : new Intl.ListFormat("fr").format(days.map((d) => LONG_DAYS[d - 1])).replace(/^./, (c) => c.toUpperCase());
};
const nameOf = (x: RepeatEnd) => typeof x === "string" ? PLACE_LABELS[x] : x.nom;

const problem = (e: unknown) => {
  const status = e instanceof HttpError ? e.status : 0;
  return status === 429 ? "Vous avez déjà 10 trajets réguliers. Supprimez-en un pour en ajouter un autre."
    : status === 404 ? "Ce trajet a été supprimé depuis un autre appareil."
    : failure(e);
};

type Ends = { from: RepeatEnd | null; to: RepeatEnd | null };
type Form = Omit<Repeat, "from" | "to"> & Ends & { id?: number; paused?: boolean };
const EMPTY: Form = { from: null, to: null, days: [1, 2, 3, 4, 5], time: "08:00", arriveBy: false, modes: ["bus", "velo", "pied"], maxTransfers: 2, wheelchair: false };

/** Un bout du trajet choisi sur la carte, et ce qu'il faut en dire. Maison et Travail restent liés au compte. */
function endOf({ place, at }: RepeatDraft["ends"][number], saved: SavedPlaces): { end: RepeatEnd | null; note?: string } {
  if (!place.at) {
    if (at.accuracy! > 100) return { end: null, note: "« Ma position » ne peut pas être répétée, et elle n'était pas assez précise pour être enregistrée. Choisissez un lieu." };
    const nom = `Position du ${new Date().toLocaleDateString("fr-FR")}`;
    return { end: { nom, lat: at.lat, lng: at.lng }, note: `« Ma position » change : le trajet utilisera toujours l'endroit où vous étiez, enregistré sous le nom « ${nom} ». Vous pouvez choisir un autre lieu.` };
  }
  if (!isPrivatePlace(place)) return { end: { nom: place.nom.slice(0, 200), ...place.at } };
  const kind = PLACE_KINDS.find((k) => saved[k] && placeKey({ nom: PLACE_LABELS[k], at: saved[k] }) === placeKey(place));
  return kind ? { end: kind } : { end: null, note: `« ${place.nom} » n'est pas, ou plus, à cette adresse dans votre compte. Choisissez un lieu.` };
}
function formOf(x: RepeatDraft | SavedRepeat | null, saved: SavedPlaces): { form: Form; notes: string[] } {
  if (!x) return { form: EMPTY, notes: [] };
  if (!("ends" in x)) {
    const lost = (end: RepeatEnd) => typeof end === "string" && !saved[end] ? null : end;
    return { form: { ...x, from: lost(x.from), to: lost(x.to) }, notes: [] };
  }
  const { ends, ...rest } = x, [a, b] = ends.map((e) => endOf(e, saved));
  return { form: { ...rest, from: a.end, to: b.end }, notes: [a, b].flatMap((e) => e.note ?? []) };
}

function RepeatForm({ of, busy, onSave, onCancel }: { of: RepeatDraft | SavedRepeat | null; busy: boolean; onSave: (r: Repeat & Partial<SavedRepeat>) => void; onCancel: () => void }) {
  const saved = useSavedPlaces();
  const [{ form, notes }, setState] = useState(() => formOf(of, saved));
  const [picking, setPicking] = useState<"from" | "to" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLFormElement>(null);
  useEffect(() => { box.current?.scrollIntoView({ block: "nearest" }); }, []); // sous une longue liste
  const change = (o: Partial<Form>) => { setError(null); setState((s) => ({ ...s, form: { ...s.form, ...o } })); };
  const pick = (end: "from" | "to", x: Found) => {
    const kind = PLACE_KINDS.find((k) => k === x.kind);
    (kind ? Promise.resolve(kind) : toSave(x)).then((place) => { change({ [end]: place }); setPicking(null); }).catch((e) => setError(failure(e)));
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const { from, to } = form;
    if (!from || !to) return setError("Choisissez un départ et une arrivée.");
    if (JSON.stringify(from) === JSON.stringify(to)) return setError("Le départ et l'arrivée sont au même endroit.");
    if (!form.days.length) return setError("Choisissez au moins un jour.");
    if (!modesFor(form.modes, form.wheelchair).length) return setError("Choisissez au moins un mode.");
    onSave({ ...form, from, to });
  };
  return (
    <form ref={box} onSubmit={submit} className="mt-4 space-y-3 border-t border-trait pt-4">
      <h3 className="text-lg">{form.id === undefined ? "Nouveau trajet régulier" : "Modifier ce trajet"}</h3>
      {notes.map((n) => <p key={n} role="status" className="rounded-md bg-brume px-3 py-2 text-sm">{n}</p>)}
      {(["from", "to"] as const).map((end) => {
        const label = end === "from" ? "Départ" : "Arrivée", place = form[end], open = picking === end;
        return (
          <div key={end}>
            <div className="flex items-center justify-between gap-3">
              <p className="min-w-0 break-words"><span className="block text-sm text-ardoise">{label}</span><span className="font-semibold" aria-live="polite">{place ? nameOf(place) : "À choisir"}</span></p>
              <button type="button" className={`${secondary} shrink-0`} aria-expanded={open} onClick={() => setPicking(open ? null : end)}>
                {open ? "Annuler" : place ? "Changer" : "Choisir"}<span className="sr-only"> : {label}</span>
              </button>
            </div>
            {open && <PlaceSearch label={`Rechercher un lieu : ${label}`} mine={foundSaved(saved)} onPick={(x) => pick(end, x)} />}
          </div>
        );
      })}
      <div role="group" aria-label="Jours" className="grid grid-cols-4 gap-2">
        {DAYS.map((label, i) => {
          const d = i + 1, on = form.days.includes(d);
          return (
            <button key={d} type="button" aria-pressed={on} aria-label={LONG_DAYS[i]} className={toggleClass}
              onClick={() => change({ days: on ? form.days.filter((x) => x !== d) : [...form.days, d].sort() })}>{label}</button>
          );
        })}
      </div>
      <div role="group" aria-label="Quand" className="grid grid-cols-2 gap-2">
        {[false, true].map((arriveBy) => (
          <button key={String(arriveBy)} type="button" aria-pressed={form.arriveBy === arriveBy} className={toggleClass} onClick={() => change({ arriveBy })}>
            {arriveBy ? "Arriver à" : "Partir à"}
          </button>
        ))}
      </div>
      <input type="time" required aria-label={form.arriveBy ? "Arriver à" : "Partir à"} value={form.time} onChange={(e) => change({ time: e.target.value })}
        className="h-11 w-full rounded-md border border-trait bg-surface px-3" />
      <ModeOptions options={form} change={change} />
      {error && <p role="alert" className="text-vide">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button className={primary} disabled={busy}>Enregistrer</button>
        <button type="button" className={secondary} disabled={busy} onClick={onCancel}>Annuler</button>
      </div>
    </form>
  );
}

/** Section « Trajets réguliers » de la page Compte, où mène aussi « Répéter ce trajet ». */
export default function RepeatSettings({ focus }: { focus: boolean }) {
  const username = useUsername();
  const places = useSavedPlaces();
  const repeats = useRepeats();
  // `of` null : nouveau trajet. Un trajet venu de la carte attend la connexion.
  const [editing, setEditing] = useState<{ of: RepeatDraft | SavedRepeat | null } | null>(() => { const of = repeatDraft(); return of && { of }; });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLElement>(null);
  useEffect(() => forgetDraft, []);
  useEffect(() => { if (focus) box.current?.scrollIntoView(); }, [focus, username]);
  // Autre compte, ou déconnexion : ce qui était en cours n'est pas pour lui.
  const last = useRef(username);
  useEffect(() => {
    if (last.current && last.current !== username) setEditing(null);
    if (username) setError(null);
    last.current = username;
  }, [username]);
  const run = (job: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    job().then(() => setEditing(null)).catch((e) => setError(problem(e))).finally(() => setBusy(false));
  };
  if (username === undefined) return null;
  return (
    <section ref={box} className={`${card} mt-4 scroll-mt-4`} aria-labelledby="trajets-reguliers">
      <h2 id="trajets-reguliers" className="text-2xl">Trajets réguliers</h2>
      <p className="mt-1 text-ardoise">
        {username ? "" : "Avec un compte, enregistrez vos trajets de la semaine. "}
        Les jours choisis, sauf fériés, nous cherchons le trajet et vous prévenons 10 min avant de partir, puis au départ, sur tous vos appareils connectés.
      </p>
      {(editing || repeats.length > 0) && <div className="mt-4"><MissingForAlerts goal="Pour être prévenu de vos trajets réguliers," /></div>}
      {username && (
        <>
          <ul className="mt-2 divide-y divide-trait">
            {repeats.map((r) => {
              const label = `${nameOf(r.from)} → ${nameOf(r.to)}`;
              const lost = [r.from, r.to].flatMap((x) => typeof x === "string" && !places[x] ? PLACE_LABELS[x] : []);
              return (
                <li key={r.id} className="py-3">
                  <p className="leading-tight font-semibold break-words">{label}</p>
                  <p className="text-ardoise">{daysText(r.days)}, {r.arriveBy ? "arriver" : "partir"} à {r.time}</p>
                  <p className="text-sm text-ardoise">{waysOf(r)}</p>
                  {r.paused && <p className="font-semibold">En pause : aucune alerte.</p>}
                  {lost.map((nom) => <p key={nom} className="text-vide">Votre lieu « {nom} » a été supprimé : modifiez ce trajet pour recevoir de nouveau ses alertes.</p>)}
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button type="button" className={secondary} disabled={busy} onClick={() => { setError(null); setEditing({ of: r }); }}>Modifier<span className="sr-only"> : {label}</span></button>
                    <button type="button" className={secondary} disabled={busy} onClick={() => run(() => saveRepeat(username, { ...r, paused: !r.paused }))}>
                      {r.paused ? "Reprendre" : "Mettre en pause"}<span className="sr-only"> : {label}</span>
                    </button>
                    <button type="button" className={secondary} disabled={busy} onClick={() => run(() => removeRepeat(username, r.id))}>Supprimer<span className="sr-only"> : {label}</span></button>
                  </div>
                </li>
              );
            })}
          </ul>
          {editing
            ? <RepeatForm key={editing.of && "id" in editing.of ? editing.of.id : "nouveau"} of={editing.of} busy={busy} onSave={(r) => run(() => saveRepeat(username, r))} onCancel={() => { setError(null); setEditing(null); }} />
            : <button type="button" className={`${secondary} mt-2 w-full`} onClick={() => { setError(null); setEditing({ of: null }); }}>Ajouter un trajet régulier</button>}
        </>
      )}
      {busy && <p className="mt-2 text-ardoise" role="status">Enregistrement…</p>}
      {error && <p className="mt-2 text-vide" role="alert">{error}</p>}
    </section>
  );
}
