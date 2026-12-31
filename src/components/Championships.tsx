import { useEffect, useState } from "react";
import { changeCost, type Championships as All, type Kind, KINDS, type Ranked } from "../../shared/game.ts";
import { HttpError, useNow, usePoll } from "../lib/api.ts";
import { write } from "../lib/favorites.ts";
import { gameChanged, share, useGame } from "../lib/game.ts";
import { href } from "../lib/route.ts";
import { when } from "./DepartAlert.tsx";
import { betText } from "./GameCard.tsx";
import SubPage from "./SubPage.tsx";
import { type Colors, LineBadge, primary, secondary, textLink } from "./ui.tsx";

export const date = (day: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${day}T12:00`).toLocaleDateString("fr-FR", options).replace(/\b1 /, "1er ");
/** « vendredi 1er janvier », « semaine du 28 décembre », « janvier 2027 ». */
export const periodName = (kind: Kind, start: string) =>
  kind === "jour" ? date(start, { weekday: "long", day: "numeric", month: "long" })
    : kind === "semaine" ? `semaine du ${date(start, { day: "numeric", month: "long" })}`
    : date(start, { month: "long", year: "numeric" });

const points = (n: number) => `${n} point${n > 1 ? "s" : ""}`;
const gap = (r: Ranked) => Math.round(1000 * (r.share - r.usual)) / 10;
const signed = new Intl.NumberFormat("fr-FR", { signDisplay: "exceptZero", minimumFractionDigits: 1 });

function Table({ rows, colors, mine }: { rows: Ranked[]; colors: Colors; mine?: string }) {
  return (
    <ol className="mt-2 divide-y divide-trait">
      {rows.map((r, i) => (
        <li key={r.ligne} className={`flex items-center gap-3 py-2 ${mine === r.ligne ? "-mx-2 rounded-md bg-or/20 px-2" : ""}`}>
          <span className="w-5 text-center font-display text-lg font-bold tabular-nums">{i + 1}</span>
          <LineBadge ligne={r.ligne} colors={colors} />
          <span className="min-w-0 flex-1 text-sm text-ardoise">
            {share(r.share)} à l'heure, {share(r.usual)} d'habitude
            {mine === r.ligne && <span className="block font-semibold text-encre">Votre ligne</span>}
          </span>
          <span className={`shrink-0 font-display text-xl font-bold tabular-nums ${gap(r) > 0 ? "text-bien" : gap(r) < 0 ? "text-vide" : ""}`}>{signed.format(gap(r))}</span>
        </li>
      ))}
    </ol>
  );
}

/** `#/compte/championnats` : la ligne qui progresse le plus sur un jour, une semaine ou un mois, et l'inscription. */
export default function Championships({ colors }: { colors: Colors }) {
  const { data, error, reload } = usePoll<All>("/api/championships", 60_000);
  const { username, data: game } = useGame();
  const [kind, setKind] = useState<Kind>("jour");
  const [ligne, setLigne] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState("");
  const now = useNow();
  const c = data?.all.find((x) => x.kind === kind);
  // Prix ou période périmés : les redemander aussitôt.
  const due = c ? Date.parse(c.entry.rises ?? c.entry.closes) : Infinity;
  useEffect(() => { if (now > due) reload(); }, [now > due]);

  const betOn = (start?: string) => game?.bets.find((b) => b.kind === kind && b.start === start);
  const mine = betOn(c?.entry.start), running = betOn(c?.current.start), before = betOn(c?.last.start);
  const open = c && c.entry.start === c.current.start;
  // Une inscription déjà faite se change contre la hausse du prix et des frais.
  const cost = !c ? 0 : mine ? changeCost(c.entry.price, mine.stake, c.entry.fee) : c.entry.price;
  const reset = () => { setLigne(null); setChanging(false); };
  const enter = () => {
    setBusy(true);
    setRefused("");
    write(username!, mine ? "/api/bets/change" : "/api/bets", { kind, ligne, price: cost, start: c!.entry.start }, "POST", reset)
      .catch((e) => setRefused(e instanceof HttpError && e.status === 422 ? "Le prix ou les inscriptions viennent de changer. Vérifiez, puis recommencez." : "Choix non enregistré. Vérifiez votre connexion, puis réessayez."))
      .finally(() => { setBusy(false); reload(); gameChanged(); });
  };
  return (
    <SubPage title="Championnats des lignes">
      <p className="mt-1 text-ardoise">La ligne qui progresse le plus gagne : sa part de bus à l'heure, comparée à celle de ses 30 jours d'avant.</p>
      <div role="group" aria-label="Durée" className="mt-4 grid grid-cols-3 gap-1 rounded-md bg-brume p-1">
        {KINDS.map((k) => (
          <button key={k} type="button" aria-pressed={k === kind} onClick={() => { setKind(k); reset(); setRefused(""); }}
            className="min-h-11 rounded-md font-semibold text-ardoise first-letter:uppercase hover:text-encre aria-pressed:bg-surface aria-pressed:text-encre">{k}</button>
        ))}
      </div>
      {!c ? (error
        ? <p className="mt-4 text-vide" role="alert">Classements indisponibles. Nouvel essai dans une minute.</p>
        : <p className="mt-4 text-ardoise" role="status">Chargement des classements…</p>) : (
        <>
          <h3 className="mt-5 text-xl first-letter:uppercase">{periodName(kind, c.current.start)}</h3>
          <p className="text-sm text-ardoise">Cagnotte : {points(c.current.pot)}, {c.current.players} inscrit{c.current.players > 1 ? "s" : ""}. Classement provisoire.</p>
          {c.current.rows.length ? <Table rows={c.current.rows} colors={colors} mine={running?.ligne} />
            : <p className="mt-2">Pas encore assez de données pour classer les lignes.</p>}

          <div className="mt-5 rounded-md bg-brume p-3">
            <h3 className="text-lg">{open ? "S'inscrire" : `Inscriptions ouvertes\u00a0: ${periodName(kind, c.entry.start)}`}</h3>
            {mine && <p className="mt-1 flex items-center gap-2"><LineBadge ligne={mine.ligne} colors={colors} className="size-8" />Votre ligne, {betText(mine)}.</p>}
            {mine && !changing ? (
              game && game.points >= cost && <button type="button" className={`${secondary} mt-3 w-full`} onClick={() => setChanging(true)}>Changer de ligne : {points(cost)}</button>
            ) : (
              <>
                <p className="mt-1">
                  {mine ? "Changement" : "Entrée"} : <b>{points(cost)}</b>
                  {!open && c.entry.pot > 0 && <> (cagnotte : {points(c.entry.pot)})</>}
                </p>
                <p className="text-sm text-ardoise">
                  {c.entry.rises && `Le prix monte ${when(c.entry.rises)}. `}Fermeture {when(c.entry.closes)}.
                  {mine && ` La hausse du prix depuis votre inscription, plus ${points(c.entry.fee)} de frais, hors cagnotte.`}
                </p>
                {username === null ? (
                  <p className="mt-2">Il faut un compte pour jouer. <a className={`${textLink} inline-flex min-h-11 items-center`} href={href("compte", "inscription")}>Créer un compte</a></p>
                ) : game && (game.points < cost ? (
                  <p className="mt-2">Vous avez {points(game.points)}. Signalez des bus à l'arrêt ou depuis la carte pour en gagner.</p>
                ) : (
                  <>
                    <div role="group" aria-label="Ligne" className="mt-3 flex flex-wrap gap-2">
                      {data!.lines.filter((l) => l !== mine?.ligne).map((l) => (
                        <button key={l} type="button" aria-pressed={l === ligne} onClick={() => setLigne(l)}
                          className="grid min-h-11 min-w-11 place-items-center rounded-md border border-trait bg-surface p-1 hover:bg-azur-50 aria-pressed:border-azur-600 aria-pressed:bg-azur-100 aria-pressed:ring-2 aria-pressed:ring-azur-600">
                          <LineBadge ligne={l} colors={colors} />
                        </button>
                      ))}
                    </div>
                    <button type="button" className={`${primary} mt-3 w-full`} disabled={busy || !ligne} onClick={enter}>
                      {!ligne ? "Choisissez une ligne" : mine ? `Passer à la ligne ${ligne} : ${points(cost)}` : `Miser ${points(cost)} sur la ligne ${ligne}`}
                    </button>
                    <p className="mt-2 text-sm text-ardoise">{!mine && "Changer ensuite de ligne sera payant. "}Vous avez {points(game.points)}.</p>
                    {mine && <button type="button" className={`${secondary} mt-2 w-full`} onClick={reset}>Garder la ligne {mine.ligne}</button>}
                  </>
                ))}
              </>
            )}
            {refused && <p className="mt-2 text-vide" role="alert">{refused}</p>}
          </div>

          {c.last.rows.length > 0 && (
            <details className="mt-4" open={before !== undefined}>
              <summary className="min-h-11 content-center font-semibold">Résultat précédent : {periodName(kind, c.last.start)}</summary>
              {before && <p className="text-ardoise">Ligne {before.ligne}. {betText(before)}.</p>}
              <Table rows={c.last.rows} colors={colors} mine={before?.ligne} />
            </details>
          )}
          <p className="mt-4 text-sm text-ardoise">
            La cagnotte, moins une commission de 10 % sur les mises, est partagée entre ceux qui ont choisi la première ligne. Si personne ne l'a, elle passe à la période suivante.
            Seules les lignes d'au moins 300 passages par jour sont classées ; les autres sont remboursées. Le prix d'entrée suit les points des joueurs.
          </p>
        </>
      )}
    </SubPage>
  );
}
