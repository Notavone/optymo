import type L from "leaflet";
import { useEffect, useMemo, useRef, useState } from "react";
import { Marker, type MarkerProps } from "react-leaflet";
import { alongAt, fade, follow } from "../../shared/busTrack.ts";
import { measure, pointAt } from "../../shared/geoUtils.ts";
import { type Bus, type Line, useNow } from "../lib/api.ts";
import { type BusState, busIcon } from "../lib/mapIcons.ts";
import { calm, type Colors, lineColor } from "./ui.tsx";

// 10 pas par seconde suffisent : Leaflet arrondit au pixel, et un bus en ville avance de 3 px/s au zoom 16.
const STEP_MS = 100;
const CALM_STEP_MS = 5000;

type Props = Omit<MarkerProps, "position" | "icon"> & { bus: Bus; lines: Line[]; colors: Colors; state?: BusState };

type Shown = { lat: number; lng: number; at: number; shape_id: string | null; along: number; drift: { lat: number; lng: number } };

// Place affichée de chaque bus dessiné et situé sur un tracé, par `pupitre`.
const onMap = new Map<string, Shown>();
/** Où un bus est dessiné en ce moment ; undefined s'il ne l'est pas. */
export const shownAt = (pupitre: string): { lat: number; lng: number } | undefined => onMap.get(pupitre);
/** Où un bus est dessiné (m le long du tracé `shape_id`), relu chaque seconde ; undefined s'il ne l'est pas sur ce tracé. */
export function useShownAlong() {
  useNow(1000);
  return (pupitre: string, shape_id: string) => {
    const s = onMap.get(pupitre);
    return s?.shape_id === shape_id ? s.along : undefined;
  };
}

/**
 * Bus qui avance en continu le long du tracé de sa ligne, selon le trajet prévu par le serveur (`bus.estimated`). Sans tracé
 * connu, il glisse d'une position GPS à la suivante.
 */
export default function BusMarker({ bus, lines, colors, state = "", ...props }: Props) {
  const { estimated } = bus;
  const marker = useRef<L.Marker>(null);
  const shown = useRef<Shown | null>(null);
  // Toujours le même tableau : react-leaflet ramènerait le bus à cette position à chaque rendu s'il changeait.
  const [start] = useState<[number, number]>(() => [bus.lat, bus.lng]);
  const path = lines.find((l) => l.shape_id === estimated?.shape_id)?.path;
  const track = useMemo(() => path && measure(path), [path]);
  const color = lineColor(colors, bus.ligne);
  const icon = useMemo(() => busIcon(bus, color, state), [bus, color, state]);

  // `icon` : une nouvelle icône arrive avec sa flèche d'origine, à réorienter tout de suite.
  useEffect(() => {
    const step = () => {
      const now = Date.now(), old = shown.current, dt = old ? now - old.at : 0;
      let shape_id: string | null = null, along = 0;
      let place: { lat: number; lng: number; deg?: number } = estimated ?? bus;
      if (estimated && track) {
        const target = alongAt(estimated.points, now);
        shape_id = estimated.shape_id;
        along = old?.shape_id === shape_id ? follow(old.along, alongAt(estimated.points, old.at), target, dt, estimated.points.length > 1) : target;
        place = pointAt(track, along);
      }
      // Écart à résorber : depuis la dernière place affichée, ou le reste du précédent si le bus suit toujours le même tracé.
      const gap = !old ? { lat: 0, lng: 0 } : shape_id && old.shape_id === shape_id ? old.drift : { lat: old.lat - place.lat, lng: old.lng - place.lng };
      const drift = { lat: fade(gap.lat, dt), lng: fade(gap.lng, dt) };
      const lat = place.lat + drift.lat, lng = place.lng + drift.lng;
      shown.current = { lat, lng, at: now, shape_id, along, drift };
      onMap.set(bus.pupitre, shown.current);
      marker.current?.setLatLng([lat, lng]);
      const arrow = marker.current?.getElement()?.querySelector("i");
      if (arrow && place.deg !== undefined) arrow.style.transform = `rotate(${place.deg}deg)`;
    };
    step();
    const id = setInterval(step, calm() ? CALM_STEP_MS : STEP_MS);
    return () => { clearInterval(id); onMap.delete(bus.pupitre); };
  }, [bus, estimated, track, icon]);

  return <Marker ref={marker} position={start} icon={icon} {...props} />;
}
