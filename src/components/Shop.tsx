import type { CSSProperties } from "react";
import { indexed, SHOP, WORN, type WornKind } from "../../shared/game.ts";
import { useGame, useShop } from "../lib/game.ts";
import { href } from "../lib/route.ts";
import SubPage from "./SubPage.tsx";
import { primary, secondary, textLink } from "./ui.tsx";

const TITLES: Record<WornKind, { title: string; text: string }> = {
  bus: { title: "Forme des bus", text: "Sur vos cartes seulement : les autres voyageurs gardent la leur." },
  titre: { title: "Titres", text: "Affiché sur votre page Compte, visible de vous seul." },
};

/** `#/compte/boutique` : formes de bus et titres. Les cadres des lignes s'achètent dans le Lignodex. */
export default function Shop() {
  const { username, data: game, error } = useGame();
  const { busy, refused, buy, wear } = useShop();
  return (
    <SubPage title="Boutique">
      <p className="mt-1 text-ardoise">Un achat est définitif et reste d'une saison à l'autre. Les points dépensés ici ne vont à personne.</p>
      {username === null && <p className="mt-3">Il faut un compte pour jouer. <a className={`${textLink} inline-flex min-h-11 items-center`} href={href("compte", "inscription")}>Créer un compte</a></p>}
      {username && !game && (error
        ? <p className="mt-3 text-vide" role="alert">Impossible de lire vos points. Nouvel essai dans une minute.</p>
        : <p className="mt-3 text-ardoise" role="status">Chargement de vos points…</p>)}
      {game && <p className="mt-3 font-display text-2xl font-bold tabular-nums">{game.points} point{game.points > 1 ? "s" : ""}</p>}
      {refused && <p className="mt-2 text-vide" role="alert">{refused}</p>}
      {WORN.map((kind) => (
        <section key={kind} aria-labelledby={`boutique-${kind}`}>
          <h3 id={`boutique-${kind}`} className="mt-5 text-xl">{TITLES[kind].title}</h3>
          <p className="text-sm text-ardoise">{TITLES[kind].text}</p>
          <ul className="mt-1 divide-y divide-trait">
            {SHOP.filter((i) => i.id.startsWith(`${kind}:`)).map(({ id, name, price }) => {
              const due = indexed(price, game?.index ?? 1), owned = game?.owned.includes(id), worn = game?.worn[kind] === id;
              return (
                <li key={id} className="flex items-center gap-3 py-2">
                  {kind === "bus" && (
                    <span data-bus={id} className="grid size-12 shrink-0 place-items-center" aria-hidden="true">
                      <span className="m-bus" style={{ "--c": "var(--color-azur-600)", "--ink": "#fff" } as CSSProperties}><span>1</span></span>
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold">{name}</span>
                    <span className="block text-sm text-ardoise">{owned ? (worn ? "Porté" : "Acheté") : `${due} points`}</span>
                  </span>
                  {game && (owned
                    ? <button type="button" className={secondary} disabled={busy} aria-label={`${worn ? "Retirer" : "Porter"} : ${name}`} onClick={() => wear(kind, worn ? null : id)}>{worn ? "Retirer" : "Porter"}</button>
                    : <button type="button" className={primary} disabled={busy || game.points < due} aria-label={`Acheter ${name}, ${due} points`} onClick={() => buy(id, due)}>Acheter</button>)}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      <p className="mt-4 text-sm text-ardoise">
        Les cadres argent et or de vos lignes s'achètent dans le <a className={textLink} href={href("compte", "lignodex")}>Lignodex</a>.
        Les prix suivent les points des joueurs : ils montent quand tout le monde en a plus, et reviennent au départ à chaque saison.
      </p>
    </SubPage>
  );
}
