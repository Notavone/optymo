import type { Championships } from "../../shared/game.ts";
import { type Line, usePoll } from "../lib/api.ts";
import { share, useGame } from "../lib/game.ts";
import { href } from "../lib/route.ts";
import { isUrban } from "./LineStops.tsx";
import SubPage from "./SubPage.tsx";
import { type Colors, isDark, lineColor, LineBadge, textLink } from "./ui.tsx";

const W = 120, H = 80, PAD = 6;
/** Le dessin d'un tracé, ramené au cadre, un point sur n : la silhouette de la ligne. */
function outline(path: Line["path"]) {
  const every = Math.ceil(path.length / 120);
  const pts = path.filter((_, i) => i % every === 0 || i === path.length - 1).map((p) => ({ x: Number(p.lng) * Math.cos(0.832), y: -Number(p.lat) })); // latitude de Belfort
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const x0 = Math.min(...xs), y0 = Math.min(...ys), w = Math.max(...xs) - x0, h = Math.max(...ys) - y0;
  const k = Math.min((W - 2 * PAD) / (w || 1), (H - 2 * PAD) / (h || 1));
  return pts.map((p) => `${((p.x - x0 - w / 2) * k + W / 2).toFixed(1)},${((p.y - y0 - h / 2) * k + H / 2).toFixed(1)}`).join(" ");
}

/** `#/compte/lignodex` : une fiche par ligne, à trouver par un signalement confirmé ou un trajet suivi. */
export default function Lignodex({ lines, colors }: { lines: Line[]; colors: Colors }) {
  const { username, data: game } = useGame();
  const { data } = usePoll<Championships>("/api/championships");
  const caught = new Map(game?.caught.map((c) => [c.ligne, c.n]));
  // Avec celles déjà trouvées : une ligne qui ne roule plus garde sa fiche.
  const all = [...new Set([...lines.map((l) => l.ligne), ...caught.keys()])].sort((a, b) => Number(a) - Number(b));
  return (
    <SubPage title="Lignodex" wide>
      <p className="mt-1 max-w-prose text-ardoise">
        Une ligne se trouve avec un « Il est là » confirmé par le GPS, ou en suivant un trajet qui la prend jusqu'à l'arrivée. Le trajet n'est pas gardé, seulement le numéro de la ligne.
      </p>
      {username === null
        ? <p className="mt-3">Il faut un compte pour commencer. <a className={`${textLink} inline-flex min-h-11 items-center`} href={href("compte", "inscription")}>Créer un compte</a></p>
        : <p className="mt-3 font-display text-2xl font-bold tabular-nums">{caught.size} / {all.length} lignes</p>}
      <ul className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {all.map((l) => {
          const shapes = lines.filter((x) => x.ligne === l), n = caught.get(l), found = n !== undefined;
          const main = shapes.length ? shapes.reduce((a, b) => b.stops.length > a.stops.length ? b : a) : null;
          const ends = [...new Set(shapes.map((s) => s.vers).filter(Boolean))].slice(0, 2), color = lineColor(colors, l);
          return (
            <li key={l} className={`rounded-md border p-3 ${found ? "border-trait" : "border-dashed border-trait bg-brume"}`}>
              <div className="flex items-center justify-between gap-2">
                {found ? <LineBadge ligne={l} colors={colors} />
                  : <span className="grid size-9 place-items-center rounded-full bg-trait font-display text-lg leading-none font-bold text-ardoise"><span className="sr-only">Ligne </span>{l}</span>}
                {main && <span className="text-sm text-ardoise">{isUrban(main) ? "Urbaine" : "Suburbaine"}</span>}
              </div>
              <svg viewBox={`0 0 ${W} ${H}`} className="my-2 w-full" fill="none" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
                {main && found && isDark(color) && <polyline points={outline(main.path)} stroke="var(--color-lisere)" strokeWidth={5} />}
                {main && <polyline points={outline(main.path)} stroke={found ? color : "var(--color-axe)"} strokeWidth={found ? 3.5 : 3} />}
              </svg>
              {found ? (
                <div className="text-sm">
                  {ends.length > 0 && <p className="leading-tight font-semibold break-words">{ends.join(" / ")}</p>}
                  <p className="mt-1 text-ardoise">
                    {main ? `${main.stops.length} arrêts` : "Ne roule pas en ce moment"}
                    {data?.usual[l] !== undefined && <><br />{share(data.usual[l])} de bus à l'heure</>}
                    <br />{n ? `${n} signalement${n > 1 ? "s" : ""} confirmé${n > 1 ? "s" : ""}` : "Trouvée en trajet"}
                  </p>
                </div>
              ) : <p className="text-sm text-ardoise">À trouver</p>}
            </li>
          );
        })}
      </ul>
    </SubPage>
  );
}
