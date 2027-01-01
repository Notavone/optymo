import { useEffect, useRef, useState } from "react";
import { type Line, type LineAlert, usePoll } from "../lib/api.ts";
import { toggleFavorite, useFavorites, useUsername } from "../lib/favorites.ts";
import { native } from "../lib/native.ts";
import { ensureDevice, useNotifications } from "../lib/notifications.ts";
import { href } from "../lib/route.ts";
import { isUrban } from "./LineStops.tsx";
import { card, type Colors, LineBadge, secondary, Star, textLink } from "./ui.tsx";

/** Ce qui manque pour recevoir les alertes, et de quoi y remédier ; rien si tout est prêt. `goal` : début de la phrase. */
export function MissingForAlerts({ goal = "Pour recevoir les alertes de vos lignes favorites," }: { goal?: string }) {
  const username = useUsername();
  const state = useNotifications();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (username === undefined || state === undefined || (username && state === "on")) return null;
  const enable = () => {
    setBusy(true);
    setError("");
    ensureDevice().then((ok) => { if (!ok) setError("Autorisation non accordée : les notifications restent désactivées."); })
      .catch(() => setError("Cela n'a pas marché. Vérifiez votre connexion, puis réessayez."))
      .finally(() => setBusy(false));
  };
  // Vers la page Compte ; déjà dessus, jusqu'à l'élément `id`.
  const link = (id: string, label: string) => (
    <a className={`${textLink} inline-flex min-h-11 items-center`} href={href("compte")}
      onClick={() => document.getElementById(id)?.scrollIntoView({ block: "center" })}>{label}</a>
  );
  return (
    <div className="rounded-md bg-brume px-3 py-2 text-sm" role="status">
      {username === null
        ? <><p>{goal} il vous faut un compte.</p>{link("username", "Se connecter ou créer un compte")}</>
        : state === "off"
        ? <><p>{goal} activez les notifications.</p><button type="button" className={`${secondary} my-1`} disabled={busy} onClick={enable}>Activer sur cet appareil</button></>
        : <>
          <p>{goal} {native ? "activez les notifications du site dans votre navigateur : l'application ne les reçoit pas." : "il faut des notifications, indisponibles pour l'instant sur cet appareil."}</p>
          {link("notifications", "Voir pourquoi")}
        </>}
      {error && <p className="text-vide" role="alert">{error}</p>}
    </div>
  );
}

/** Le même rappel là où une ligne est affichée, seulement si on vient de l'ajouter aux favoris. */
export function LineAlertHint({ ligne }: { ligne: string }) {
  const on = useFavorites().lines.includes(ligne);
  const [was, setWas] = useState({ ligne, on });
  if (was.ligne !== ligne) setWas({ ligne, on }); // autre ligne choisie dans la même vue
  return on && was.ligne === ligne && !was.on ? <MissingForAlerts /> : null;
}

/** Section « Lignes favorites » de la page Compte : toutes les lignes à cocher, et les perturbations de celles choisies. */
export default function FavoriteLines({ lines, colors, focus }: { lines: Line[]; colors: Colors; focus: boolean }) {
  const favorites = useFavorites().lines;
  const username = useUsername();
  const { data, error } = usePoll<LineAlert[]>(favorites.length ? "/api/line-alerts" : null, 60_000);
  const box = useRef<HTMLElement>(null);
  // Une notification ouvre cette section ; `username` : la section au-dessus change de hauteur une fois le compte connu.
  useEffect(() => { if (focus) box.current?.scrollIntoView(); }, [focus, username]);

  const urban = new Set(lines.filter(isUrban).map((l) => l.ligne));
  // Avec les favorites : une ligne qui ne roule plus doit pouvoir être retirée.
  const all = [...new Set([...lines.map((l) => l.ligne), ...favorites])].sort((a, b) => Number(a) - Number(b));
  const alerts = (data ?? []).filter((a) => a.lignes.some((l) => favorites.includes(l)));
  const group = (label: string, list: string[]) => list.length > 0 && (
    <div role="group" aria-label={label} className="mt-4">
      <h3 className="mb-2 text-lg">{label}</h3>
      <div className="flex flex-wrap gap-2">
        {list.map((l) => {
          const on = favorites.includes(l);
          return (
            <button key={l} type="button" aria-pressed={on} title={on ? `Retirer la ligne ${l} des favoris` : `Ajouter la ligne ${l} aux favoris`}
              onClick={() => toggleFavorite("lines", l)}
              className="flex min-h-11 items-center gap-1.5 rounded-md border border-trait px-2 hover:bg-azur-50 aria-pressed:border-azur-600 aria-pressed:bg-azur-100">
              <LineBadge ligne={l} colors={colors} className="size-8" />
              <Star on={on} className="size-5" />
            </button>
          );
        })}
      </div>
    </div>
  );
  return (
    <section ref={box} className={`${card} mt-4 scroll-mt-4`} aria-labelledby="lignes-favorites">
      <h2 id="lignes-favorites" className="text-2xl">Lignes favorites</h2>
      <p className="mt-1 text-ardoise">Avec un compte et les notifications activées, vous recevez une alerte quand l'une d'elles est perturbée, jamais entre 22 h et 6 h.</p>
      {favorites.length > 0 && (
        <div className="mt-4 space-y-3">
          <MissingForAlerts />
          {alerts.map((a, i) => (
            <div key={i} className="rounded-md bg-or/20 px-3 py-2">
              <p className="flex flex-wrap items-center gap-1.5 font-semibold">
                {a.lignes.map((l) => <LineBadge key={l} ligne={l} colors={colors} className="size-7 text-sm" />)}
                <span className="first-letter:uppercase">{a.title}</span>
              </p>
              <p className="mt-1">{a.body}</p>
              {a.link && <a className={`${textLink} inline-flex min-h-11 items-center`} href={a.link} target="_blank" rel="noreferrer">Détails sur le site d'Optymo</a>}
            </div>
          ))}
          {data && alerts.length === 0 && <p className="text-ardoise">Aucune perturbation en cours sur vos lignes.</p>}
          {error && !data && <p className="text-vide" role="alert">Impossible de vérifier les perturbations en cours. Nouvel essai dans une minute.</p>}
        </div>
      )}
      {group("Lignes urbaines", all.filter((l) => urban.has(l)))}
      {group("Lignes suburbaines", all.filter((l) => !urban.has(l)))}
    </section>
  );
}
