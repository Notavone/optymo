import { type ReactNode, useState } from "react";
import { type Championships, FRAMES, frameId, indexed } from "../../shared/game.ts";
import { type Ride, type RideTotal, stationsOf } from "../../shared/rides.ts";
import { type Line, usePoll } from "../lib/api.ts";
import { useBikes } from "../lib/bikes.ts";
import { share, useGame, useShop } from "../lib/game.ts";
import { locate, locateError } from "../lib/geolocate.ts";
import type { Coords } from "../lib/native.ts";
import { distance } from "../lib/places.ts";
import { href } from "../lib/route.ts";
import { lasting } from "../lib/trips.ts";
import { setAutoVisit, useAutoVisit, visit } from "../lib/visits.ts";
import { isUrban } from "./LineStops.tsx";
import SubPage from "./SubPage.tsx";
import { type Colors, Icon, isDark, lineColor, LineBadge, secondary, textLink } from "./ui.tsx";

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

const plural = (n: number, one: string) => `${n} ${one}${n > 1 ? "s" : ""}`;
const sum = (rides: RideTotal[]) => rides.reduce((t, r) => ({ n: t.n + r.n, seconds: t.seconds + r.seconds, meters: t.meters + r.meters }), { n: 0, seconds: 0, meters: 0 });
const length = (t: { seconds: number; meters: number }) => `${lasting(t.seconds)}, ${distance(t.meters)}`;
const of = (rides: RideTotal[] | undefined, kind: Ride["kind"]) => rides?.filter((r) => r.kind === kind) ?? [];

const grid = "mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4";
const cardClass = (found: boolean) => `rounded-md border p-3 ${found ? "border-trait" : "border-dashed border-trait bg-brume"}`;
const NoAccount = () =>
  <p className="mt-3">Il faut un compte pour commencer. <a className={`${textLink} inline-flex min-h-11 items-center`} href={href("compte", "inscription")}>Créer un compte</a></p>;
const Count = ({ children }: { children: ReactNode }) => <p className="mt-3 font-display text-2xl font-bold tabular-nums">{children}</p>;

/** Trouve la station et les bus autour de l'usager, au clic ou tout seul (`AutoVisit`). */
function OnSite() {
  const { username, data: game } = useGame();
  const { data: stations } = useBikes();
  const auto = useAutoVisit();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; bad?: boolean } | null>(null);
  if (!username || !game || !stations) return null;
  const search = async (): Promise<{ text: string; bad?: boolean }> => {
    let coords: Coords;
    try { ({ coords } = await locate()); } catch (e) { return { text: locateError(e), bad: true }; }
    try {
      const found = await visit(username, game, stations, coords);
      if (!found) return { text: "Votre position est trop imprécise. Réessayez à l'extérieur.", bad: true };
      if (!found.around) return { text: "Aucune station à moins de 100 m ni aucun bus à moins de 200 m de vous.", bad: true };
      return { text: found.names.length ? `Trouvé : ${found.names.join(", ")}.` : "Tout ce qui est autour de vous est déjà dans votre Lignodex." };
    } catch {
      return { text: "Rien n'a été enregistré. Vérifiez votre connexion, puis réessayez.", bad: true };
    }
  };
  /** Au clic : le navigateur ne demande la position qu'ici. Refusée, l'option reste éteinte. */
  const enable = async () => {
    try { await locate(); setAutoVisit(true); return null; } catch (e) { return { text: locateError(e), bad: true }; }
  };
  const run = (f: () => Promise<typeof result>) => { setBusy(true); setResult(null); f().then(setResult).finally(() => setBusy(false)); };
  return (
    <div className="mt-3">
      <button type="button" className={secondary} disabled={busy} onClick={() => run(search)}>
        <Icon name="position" className="size-5" />{busy ? "Recherche…" : "Je suis sur place"}
      </button>
      <label className="mt-2 flex min-h-11 max-w-prose cursor-pointer items-center gap-3">
        <input type="checkbox" checked={auto} disabled={busy} onChange={(e) => e.target.checked ? run(enable) : setAutoVisit(false)} className="size-4 shrink-0 accent-azur-600" />
        <span>Trouver tout seul quand je marche<span className="text-ardoise">, tant que le site est à l'écran, sur cet appareil. Utilise un peu de batterie.</span></span>
      </label>
      {result && <p role={result.bad ? "alert" : "status"} className={`mt-2 ${result.bad ? "text-vide" : "font-semibold text-bien"}`}>{result.text}</p>}
    </div>
  );
}

const FRAME_CLASS = { argent: "ring-3 ring-axe", or: "ring-3 ring-or" };

/** `#/compte/lignodex` : une fiche par ligne, à trouver par un signalement confirmé, un trajet suivi ou en allant près d'un bus, et celle des vélos. */
export default function Lignodex({ lines, colors }: { lines: Line[]; colors: Colors }) {
  const { username, data: game } = useGame();
  const { busy, refused, buy } = useShop();
  const { data } = usePoll<Championships>("/api/championships");
  const stations = useBikes().data;
  const caught = new Map(game?.caught.map((c) => [c.ligne, c.n]));
  const byLine = new Map(of(game?.rides, "ligne").map((r) => [r.code, r]));
  // Un trajet à vélo compte à ses deux stations : les prises seules, pour ne pas le compter deux fois.
  const bus = sum([...byLine.values()]), bike = sum(of(game?.rides, "prise"));
  const used = stationsOf(game?.rides ?? []);
  // Avec celles déjà trouvées : une ligne qui ne roule plus garde sa fiche.
  const all = [...new Set([...lines.map((l) => l.ligne), ...caught.keys()])].sort((a, b) => a.localeCompare(b, "fr", { numeric: true }));
  return (
    <SubPage title="Lignodex" wide>
      <p className="mt-1 max-w-prose text-ardoise">
        Une ligne se trouve avec un « Il est là » confirmé par le GPS, en suivant un trajet que la position de votre téléphone confirme, ou en allant à pied près d'un de ses bus. Votre position ne quitte pas l'appareil. Le compte ne garde que des totaux : ni date, ni trajet.
      </p>
      <OnSite />
      {username === null ? <NoAccount /> : <Count>{caught.size} / {all.length} lignes</Count>}
      {game && caught.size > 0 && <p className="text-ardoise">Vous avez {plural(game.points, "point")} : de quoi encadrer vos lignes en argent, puis en or.</p>}
      {refused && <p className="mt-2 text-vide" role="alert">{refused}</p>}
      {bus.n > 0 && <p className="text-ardoise">En bus : {plural(bus.n, "trajet")}, {length(bus)}</p>}
      <ul className={grid}>
        <li>
          <a href={href("compte", "lignodex", "velos")} className={`${cardClass(used.size > 0)} block h-full hover:border-azur-600 hover:bg-azur-50`}>
            <span className="flex items-center justify-between gap-2">
              <b className="font-display text-lg text-azur-700">Vélos</b><Icon name="back" className="size-5 rotate-180 text-ardoise" />
            </span>
            <Icon name="velos" className={`mx-auto my-4 size-14 ${used.size ? "text-bien" : "text-axe"}`} />
            <span className="block text-sm text-ardoise">
              <b className="font-semibold text-encre">{stations ? `${stations.filter((s) => used.has(s.code)).length} / ${stations.length} stations` : "Toutes les stations"}</b>
              {bike.n > 0 && <><br />{plural(bike.n, "trajet")}<br />{length(bike)}</>}
            </span>
          </a>
        </li>
        {all.map((l) => {
          const shapes = lines.filter((x) => x.ligne === l), n = caught.get(l), found = n !== undefined, total = byLine.get(l), ridden = total?.n ? total : null;
          const main = shapes.length ? shapes.reduce((a, b) => b.stops.length > a.stops.length ? b : a) : null;
          const ends = [...new Set(shapes.map((s) => s.vers).filter(Boolean))].slice(0, 2), color = lineColor(colors, l);
          const framed = FRAMES.filter((f) => game?.owned.includes(frameId(l, f.id))).at(-1);
          const next = FRAMES.find((f) => !game?.owned.includes(frameId(l, f.id))), due = next && game ? indexed(next.price, game.index) : 0;
          return (
            <li key={l} className={`${cardClass(found)} ${framed ? FRAME_CLASS[framed.id] : ""}`}>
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
                  {ridden && <p className="mt-1">{plural(ridden.n, "trajet")}<br />{length(ridden)}</p>}
                  <p className="mt-1 text-ardoise">
                    {main ? `${main.stops.length} arrêts` : "Tracé inconnu en ce moment"}
                    {data?.usual[l] !== undefined && <><br />{share(data.usual[l])} de bus à l'heure</>}
                    {n ? <><br />{plural(n, "signalement")} confirmé{n > 1 ? "s" : ""}</> : !ridden && <><br />Trouvée {total ? "sur place" : "en trajet"}</>}
                    {framed && <span className="sr-only">. Cadre {framed.name}</span>}
                  </p>
                  {game && next && (
                    <button type="button" className={`${secondary} mt-2 w-full px-2`} disabled={busy || game.points < due} aria-label={`Ligne ${l} : cadre ${next.name}, ${due} points`} onClick={() => buy(frameId(l, next.id), due)}>
                      Cadre {next.name} : {due}
                    </button>
                  )}
                </div>
              ) : <p className="text-sm text-ardoise">À trouver</p>}
            </li>
          );
        })}
      </ul>
    </SubPage>
  );
}

/** `#/compte/lignodex/velos` : toutes les stations de vélos, trouvées en y allant, ou en y prenant ou en y rendant un vélo. */
export function LignodexBikes() {
  const { username, data: game } = useGame();
  const { data: stations, down } = useBikes();
  const rides = game?.rides ?? [], used = stationsOf(rides), total = sum(of(rides, "prise"));
  return (
    <SubPage title="Lignodex : vélos" wide back={{ to: href("compte", "lignodex"), text: "Lignodex" }}>
      <p className="mt-1 max-w-prose text-ardoise">
        Une station se trouve en y allant à pied, ou en y prenant ou en y rendant un vélo pendant un trajet suivi que la position de votre téléphone confirme. Votre position ne quitte pas l'appareil. Le compte ne garde que des totaux : ni date, ni trajet.
      </p>
      <OnSite />
      {username === null ? <NoAccount /> : stations && <Count>{stations.filter((s) => used.has(s.code)).length} / {stations.length} stations</Count>}
      {total.n > 0 && <p className="text-ardoise">À vélo : {plural(total.n, "trajet")}, {length(total)}</p>}
      {!stations && <p className="mt-3 text-ardoise" role="status">{down ? "Impossible de charger les stations. Nouvel essai dans une minute." : "Chargement des stations…"}</p>}
      <ul className={grid}>
        {stations?.map(({ code, nom }) => {
          const here = rides.filter((r) => r.code === code && r.kind !== "ligne"), found = here.length > 0;
          const taken = sum(of(here, "prise")).n, back = sum(of(here, "retour")).n;
          return (
            <li key={code} className={cardClass(found)}>
              <Icon name="velos" className={`size-7 ${found ? "text-bien" : "text-axe"}`} />
              <p className={`mt-2 leading-tight font-semibold break-words ${found ? "" : "text-ardoise"}`}>{nom}</p>
              <p className="mt-1 text-sm text-ardoise">
                {found ? taken + back === 0 ? "Trouvée sur place" : <>{plural(taken, "vélo")} pris, {back} rendu{back > 1 ? "s" : ""}<br />{length(sum(here))}</> : "À trouver"}
              </p>
            </li>
          );
        })}
      </ul>
    </SubPage>
  );
}
