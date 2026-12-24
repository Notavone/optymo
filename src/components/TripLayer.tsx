import { CircleMarker, Polyline, Tooltip } from "react-leaflet";
import type { Trip, TripAnswer } from "../../shared/trips.ts";
import { type Colors, isDark, lineColor } from "./ui.tsx";

const INK = "var(--color-encre)", GREEN = "var(--color-bien)", SURFACE = "var(--color-surface)";
// Sous une ligne trop sombre, le fond reste blanc dans les deux thèmes.
const under = (color: string) => isDark(color) ? "#fff" : SURFACE;

/** Le trajet choisi sur la carte (calque « trajet ») : marche en pointillés, vélo en vert, bus dans la couleur de sa ligne. */
export default function TripLayer({ trip, paths, colors }: { trip: Trip; paths: TripAnswer["paths"]; colors: Colors }) {
  const ends = [paths[trip.legs[0].path][0], paths[trip.legs.at(-1)!.path].at(-1)!];
  return (
    <>
      {trip.legs.map((l, i) => {
        const color = l.kind === "bus" ? lineColor(colors, l.ligne) : l.kind === "walk" ? INK : GREEN;
        return [
          <Polyline key={`${i}-fond`} positions={paths[l.path]} pane="trajet" interactive={false} pathOptions={{ color: l.kind === "bus" ? under(color) : SURFACE, weight: 10, opacity: 0.9 }} />,
          <Polyline key={i} positions={paths[l.path]} pane="trajet" interactive={false}
            pathOptions={{ color, weight: l.kind === "walk" ? 5 : 6, dashArray: l.kind === "walk" ? "0.1 9" : undefined }} />,
        ];
      })}
      {trip.legs.flatMap((l, i) => l.kind !== "bus" ? [] : l.stops.map((s, k) => {
        const major = k === 0 || k === l.stops.length - 1;
        return (
          <CircleMarker key={`${i}-${k}`} center={[s.lat, s.lng]} radius={major ? 7 : 3.5} pane="trajet" interactive={false}
            pathOptions={{ color: lineColor(colors, l.ligne), weight: major ? 4 : 2, fillColor: under(lineColor(colors, l.ligne)), fillOpacity: 1 }}>
            {major && <Tooltip pane="tooltipPane" className="nom" direction="top" offset={[0, -9]} permanent>{s.nom}</Tooltip>}
          </CircleMarker>
        );
      }))}
      {ends.map((p, i) => (
        <CircleMarker key={i} center={p} radius={8} pane="trajet" interactive={false} pathOptions={{ color: i ? SURFACE : INK, weight: i ? 3 : 5, fillColor: i ? INK : SURFACE, fillOpacity: 1 }} />
      ))}
    </>
  );
}
