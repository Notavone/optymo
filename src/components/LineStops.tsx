import { useEffect, useRef, useState } from "react";
import { stopPosition } from "../../shared/busTrack.ts";
import { type Line, type Place, time } from "../lib/api.ts";
import { go, href } from "../lib/route.ts";
import { useShownAlong } from "./BusMarker.tsx";
import { LineAlertHint } from "./FavoriteLines.tsx";
import { type Colors, FavoriteButton, Icon, inkOn, isDark, lineColor, LiveMark } from "./ui.tsx";

// Gardés d'un arrêt à l'autre (la vue est recréée à chaque arrêt) : le dernier tracé parcouru, et le fil ouvert ou fermé.
const saved: { shape: string; open: boolean | null } = { shape: "", open: null };

/** Tracés "UN…" chez Optymo ; les autres sont suburbains. */
export const isUrban = (l: Line) => l.shape_id.startsWith("UN");
/** Pas le dernier arrêt de la liste : la ligne 9 est une boucle, son retour à République n'y est pas. */
const terminus = (l: Line) => l.vers;

/** Tous les arrêts d'un tracé, dans l'ordre : l'arrêt `code` en grand, le bus `bus` à sa place et ses heures de passage (`place`). */
export default function LineStops({ line, colors, code, bus, place, link, startOpen = true }: {
  line: Line; colors: Colors; code?: string; bus?: string; place?: Place; link: (code: string) => string; startOpen?: boolean;
}) {
  const along = useShownAlong()(bus ?? "", line.shape_id);
  // Sa place sur la carte, en avance sur `place` ; mais le GPS prouve qu'il est au moins là.
  const pos = place && Math.max(place.pos, along === undefined ? 0 : stopPosition(line, along));
  const [open] = useState(saved.open ?? startOpen);
  const box = useRef<HTMLOListElement>(null);
  const color = lineColor(colors, line.ligne);
  const edge = isDark(color) ? "var(--color-lisere)" : "transparent";
  const busRow = pos === undefined ? -1 : Math.ceil(pos);
  const between = pos !== undefined && pos !== busRow;
  const here = line.stops.findIndex((s) => s.code === code);
  // Pas `scrollIntoView` : il ferait aussi défiler le panneau ou la page.
  const center = () => {
    const ol = box.current, li = ol?.children[here >= 0 ? here : busRow] as HTMLElement | undefined;
    if (ol && li) ol.scrollTop = li.offsetTop - (ol.clientHeight - li.offsetHeight) / 2;
  };
  useEffect(center, [line.shape_id, code]); // pas `pos` : la liste ne doit pas bouger sous le doigt à chaque relevé
  return (
    <details open={open} onToggle={center} className="rounded-md bg-brume">
      <summary className="min-h-11 cursor-pointer py-2.5 pr-12 pl-3 font-semibold"
        onClick={(e) => { saved.open = !(e.currentTarget.parentElement as HTMLDetailsElement).open; }}>
        Arrêts de la ligne {line.ligne} vers {terminus(line)}
      </summary>
      <ol ref={box} className="relative max-h-52 overflow-y-auto overscroll-contain pb-2 md:max-h-72">
        {line.stops.map((s, i) => {
          const on = i === here;
          const at = place?.times?.[i]; // `times` absent : serveur pas encore redémarré
          const past = pos !== undefined && i < pos;
          return (
            <li key={s.code} className="relative">
              <a href={link(s.code)} aria-current={on || undefined} onClick={() => { saved.shape = line.shape_id; }}
                className={`flex items-center gap-3 pr-3 pl-2 leading-tight -outline-offset-2 hover:bg-azur-50 ${on ? "min-h-14 font-display text-xl font-bold" : "min-h-11"}`}>
                <span className="relative grid w-8 shrink-0 place-items-center self-stretch">
                  <span className="absolute w-1" style={{ background: color, boxShadow: `-1px 0 ${edge}, 1px 0 ${edge}`, top: i === 0 ? "50%" : 0, bottom: i === line.stops.length - 1 ? "50%" : 0 }} />
                  <span className={`relative rounded-full bg-surface ${on ? "size-6 border-[5px]" : "size-3.5 border-[3px]"}`} style={{ borderColor: color, boxShadow: `0 0 0 1px ${edge}` }} />
                </span>
                <span className="min-w-0 flex-1">
                  {s.nom}
                  {i === busRow && <span className="sr-only">{between ? ", prochain arrêt du bus" : ", le bus est ici"}</span>}
                </span>
                {at && (
                  <span className={`flex shrink-0 items-center gap-1.5 tabular-nums ${past ? "text-ardoise" : "font-semibold"}`}>
                    {!past && <LiveMark />}
                    <span className="sr-only">{past ? "passé à " : "prévu à "}</span>
                    {time(at)}
                  </span>
                )}
              </a>
              {i === busRow && (
                <span className="pointer-events-none absolute left-2 z-10 grid size-8 -translate-y-1/2 place-items-center rounded-full border-2 border-surface shadow-flottant"
                  style={{ top: between ? 0 : "50%", background: color, color: inkOn(color) }}>
                  <Icon name="bus" />
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </details>
  );
}

/**
 * Le fil vu d'un arrêt, avec le choix de la ligne et du sens : ceux du bus suivi (`place`), sinon les derniers parcourus,
 * sinon ceux du prochain bus (`coming`) à l'ouverture. `ready` : les données qui décident de ce choix sont arrivées.
 */
export function StopLine({ code, lines, colors, onMap, bus, place, coming, ready }: {
  code: string; lines: Line[]; colors: Colors; onMap: boolean; bus?: string; place: Place | null; coming?: string; ready: boolean;
}) {
  const [picked, setPicked] = useState(saved.shape);
  const [first, setFirst] = useState<string | null>(null);
  if (ready && first === null) setFirst(coming ?? ""); // figé : la liste ne change pas de ligne à chaque bus qui passe
  const here = lines.filter((l) => l.complete && l.stops.some((s) => s.code === code));
  const find = (id?: string | null) => here.find((l) => l.shape_id === id);
  const wanted = find(place?.shape_id) ?? find(picked) ?? find(first);
  // Une seule variante par ligne et terminus : celle voulue, sinon la plus longue.
  const byEnd = new Map<string, Line>();
  for (const l of [...here].sort((a, b) => Number(b === wanted) - Number(a === wanted) || b.stops.length - a.stops.length)) {
    const k = `${l.ligne}|${terminus(l)}`;
    if (!byEnd.has(k)) byEnd.set(k, l);
  }
  const options = [...byEnd.values()].sort((a, b) => Number(a.ligne) - Number(b.ligne) || terminus(a).localeCompare(terminus(b)));
  const line = wanted ?? options[0];
  if (!line || (!ready && (bus || !wanted))) return null;
  const pick = (id: string) => {
    saved.shape = id;
    setPicked(id);
    if (bus) go("carte", "arret", code); // une autre ligne : on ne suit plus ce bus
  };
  return (
    <div className="space-y-2">
      {options.length > 1 && (
        <select aria-label="Ligne et sens" value={line.shape_id} onChange={(e) => pick(e.target.value)}
          className="h-11 w-full rounded-md border border-trait bg-surface px-3 font-semibold">
          {options.map((l) => <option key={l.shape_id} value={l.shape_id}>Ligne {l.ligne} vers {terminus(l)}</option>)}
        </select>
      )}
      <div className="relative">
        <LineStops line={line} colors={colors} code={code} bus={bus} place={line.shape_id === place?.shape_id ? place : undefined}
          startOpen={!onMap || matchMedia("(min-width: 768px)").matches}
          link={(c) => onMap ? href("carte", "arret", c, ...(bus ? [bus] : [])) : href("arrets", c)} />
        <div className="absolute top-0 right-0"><FavoriteButton kind="lines" code={line.ligne} name={`la ligne ${line.ligne}`} /></div>
      </div>
      <LineAlertHint ligne={line.ligne} />
    </div>
  );
}
