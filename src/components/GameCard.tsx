import { type Bet, DUEL, type Game, LEVELS, levelOf, REPORT_POINTS, REPORTS_PER_DAY, SHOP } from "../../shared/game.ts";
import { stationsOf } from "../../shared/rides.ts";
import { duelText, share, useGame } from "../lib/game.ts";
import { href } from "../lib/route.ts";
import { date, periodName } from "./Championships.tsx";
import { card, type Colors, Icon, LineBadge } from "./ui.tsx";

/** Issue d'un pari de championnat. */
export const betText = ({ won, stake }: Pick<Bet, "won" | "stake">) =>
  won === null ? `${stake} points misés` : won > stake ? `Gagné : ${won} points` : won ? `${won} points rendus` : "Perdu";

const Go = ({ to, title, text }: { to: string; title: string; text: string }) => (
  <a href={to} className="flex min-h-14 items-center gap-3 rounded-md border border-trait px-3 py-2 hover:border-azur-600 hover:bg-azur-50">
    <span className="min-w-0 flex-1"><span className="block font-semibold text-azur-700">{title}</span><span className="block text-sm text-ardoise">{text}</span></span>
    <Icon name="back" className="size-5 rotate-180 text-ardoise" />
  </a>
);

function found({ caught, rides }: Game) {
  const lines = caught.length, stations = stationsOf(rides).size;
  return `${lines} ligne${lines > 1 ? "s" : ""} et ${stations} station${stations > 1 ? "s" : ""} trouvée${lines + stations > 1 ? "s" : ""}`;
}

/** Section « Jeu » de la page Compte : points, fiabilité, paris en cours, et l'entrée des championnats et du Lignodex. */
export default function GameCard({ colors }: { colors: Colors }) {
  const { username, data: game, error } = useGame();
  if (username === undefined) return null;
  const level = game && levelOf(game.weight), next = level && LEVELS[LEVELS.indexOf(level) + 1];
  return (
    <section className={`${card} mt-4`} aria-labelledby="jeu">
      <h2 id="jeu" className="text-2xl">Jeu</h2>
      {username === null && <p className="mt-1 text-ardoise">Avec un compte, chaque « Il est là » confirmé par le GPS rapporte {REPORT_POINTS} points, à miser sur les lignes ou à un arrêt.</p>}
      {username && !game && (error
        ? <p className="mt-1 text-vide" role="alert">Impossible de lire vos points. Nouvel essai dans une minute.</p>
        : <p className="mt-1 text-ardoise" role="status">Chargement de vos points…</p>)}
      {game && level && (
        <>
          {game.worn.titre && <p className="font-semibold text-or-700">{SHOP.find((i) => i.id === game.worn.titre)?.name}</p>}
          <p className="mt-2 font-display text-4xl leading-none font-bold tabular-nums">{game.points} <span className="text-xl font-semibold">point{game.points > 1 ? "s" : ""}</span></p>
          <p className="mt-1 text-sm text-ardoise">
            +{REPORT_POINTS} par « Il est là » confirmé par le GPS, {REPORTS_PER_DAY} fois par jour au plus. Aujourd'hui : {game.paidToday} sur {REPORTS_PER_DAY}.
          </p>
          <p className="mt-1 text-sm text-ardoise">
            La saison finit le {date(game.seasonEnd, { day: "numeric", month: "long" })} : vos points repartiront de zéro, vos achats resteront.
            {game.index > 1 && ` Les joueurs ont plus de points qu'au départ : les prix sont multipliés par ${game.index.toLocaleString("fr-FR")}.`}
          </p>
          <h3 className="mt-5 text-lg">{game.trusted ? "Signaleur de confiance" : `Niveau : ${level.name}`}</h3>
          {!game.trusted && (
            <div className="mt-2 h-2 rounded-full bg-brume" role="progressbar" aria-label="Fiabilité" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(100 * game.weight)}>
              <div className="h-full rounded-full bg-azur-600" style={{ width: `${100 * game.weight}%` }} />
            </div>
          )}
          <p className="mt-2 text-sm text-ardoise">
            {game.checked === 0 ? "Aucun signalement vérifié pour l'instant. " : `${game.confirmed} signalement${game.confirmed > 1 ? "s" : ""} confirmé${game.confirmed > 1 ? "s" : ""} sur ${game.checked} vérifié${game.checked > 1 ? "s" : ""}. `}
            {game.trusted
              ? "Vos signalements placent le bus aussitôt, pour tout le monde."
              : `Vos signalements comptent à ${share(game.weight)} pour placer un bus.${next ? ` Niveau ${next.name} à ${share(next.from)}.` : ""}`}
          </p>
        </>
      )}
      <div className="mt-4 space-y-2">
        <Go to={href("compte", "championnats")} title="Championnats des lignes" text="Quelle ligne progressera le plus ? Jour, semaine et mois" />
        <Go to={href("compte", "boutique")} title="Boutique" text="Formes de bus et titres, contre vos points" />
        <Go to={href("compte", "lignodex")} title="Lignodex" text={game ? found(game) : "La collection des lignes et des stations de vélos"} />
      </div>
      {game && game.bets.length + game.duels.length > 0 && (
        <>
          <h3 className="mt-5 text-lg">Vos paris</h3>
          <ul className="mt-1 divide-y divide-trait">
            {game.bets.map((b) => (
              <li key={b.kind + b.start} className="flex items-center gap-3 py-2">
                <LineBadge ligne={b.ligne} colors={colors} className="size-8" />
                <span className="min-w-0 flex-1 first-letter:uppercase">{periodName(b.kind, b.start)}</span>
                <span className={`shrink-0 text-sm ${b.won && b.won > b.stake ? "font-semibold text-bien" : "text-ardoise"}`}>{betText(b)}</span>
              </li>
            ))}
            {game.duels.map((d) => (
              <li key={d.id} className="flex items-center gap-3 py-2">
                {d.ligne ? <LineBadge ligne={d.ligne} colors={colors} className="size-8" /> : <span className="size-8" />}
                <span className="min-w-0 flex-1">
                  Duel
                  <span className="block text-sm text-ardoise">
                    {d.won === null ? "En attente du passage du bus" : d.ligne ? duelText(d) : `${new Date(`${d.at}T12:00`).toLocaleDateString("fr-FR", { day: "numeric", month: "long" })} : ${d.won > DUEL.stake ? `gagné, ${d.won} points` : d.won ? "mise rendue" : "perdu"}`}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
