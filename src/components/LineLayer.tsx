import L from "leaflet";
import { useMemo, useState } from "react";
import { Polyline, useMap, useMapEvents } from "react-leaflet";
import { bundle, layout } from "../../shared/parallel.ts";
import type { Line } from "../lib/api.ts";
import { type Colors, isDark, lineColor } from "./ui.tsx";

/**
 * Tracés des lignes, côte à côte dans les rues qu'elles partagent. L'écart est en pixels, donc recalculé à chaque zoom.
 * `front` : lignes mises en avant, les autres s'estompent (null : aucune sélection).
 */
export default function LineLayer({ lines, colors, front, width }: { lines: Line[]; colors: Colors; front: Set<string> | null; width: number }) {
  const map = useMap();
  const [zoom, setZoom] = useState(map.getZoom());
  useMapEvents({ zoomend: () => setZoom(map.getZoom()) });
  // Clé en texte : la liste affichée est refaite à chaque relevé, avec le même contenu.
  const key = lines.map((l) => l.shape_id).join();
  const bundles = useMemo(() => bundle(lines), [key]);
  const strokes = useMemo(() =>
    layout(bundles, (p) => { const q = map.project([p.lat, p.lng], zoom); return [q.x, q.y]; }, width)
      .map((s) => ({ ...s, parts: s.parts.map((part) => part.map(([x, y]) => map.unproject(L.point(x, y), zoom))) })), [bundles, map, zoom, width]);
  const isFront = (l: string) => !front || front.has(l);
  const opacity = (l: string) => isFront(l) ? 0.85 : 0.12;
  return (
    <>
      {/* D'abord les liserés : ils ne doivent pas mordre sur les lignes voisines. */}
      {strokes.filter((s) => isDark(lineColor(colors, s.ligne))).map((s) => (
        <Polyline key={`${s.ligne}|${s.width}|lisere`} interactive={false} positions={s.parts} smoothFactor={0.5}
          pathOptions={{ color: "var(--color-lisere)", weight: s.width + 2.5, opacity: opacity(s.ligne) }} />
      ))}
      {strokes.map((s) => (
        <Polyline key={`${s.ligne}|${s.width}`} interactive={false} positions={s.parts} smoothFactor={0.5}
          pathOptions={{ color: lineColor(colors, s.ligne), weight: s.width, opacity: opacity(s.ligne) }} />
      ))}
    </>
  );
}
