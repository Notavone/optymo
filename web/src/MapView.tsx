import L from "leaflet";
import { useState } from "react";
import { Line as ChartLine, LineChart, Tooltip as ChartTooltip, XAxis, YAxis } from "recharts";
import { CircleMarker, MapContainer, Marker, Polyline, Popup, TileLayer, Tooltip } from "react-leaflet";
import { type BikeForecast, type BikeStation, type Bus, type Line, type Stop, time, usePoll } from "./api.ts";

// Cap en degrés de la position précédente vers l'actuelle (null si immobile).
function bearing(b: Bus) {
  if (!b.prev || (b.prev.lat === b.lat && b.prev.lng === b.lng)) return null;
  const r = Math.PI / 180;
  const y = Math.sin((b.lng - b.prev.lng) * r) * Math.cos(b.lat * r);
  const x = Math.cos(b.prev.lat * r) * Math.sin(b.lat * r) -
    Math.sin(b.prev.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - b.prev.lng) * r);
  return Math.atan2(y, x) / r;
}

function busIcon(b: Bus, color: string) {
  const deg = bearing(b);
  const arrow = deg === null ? "" : `<i class="arrow" style="transform: rotate(${deg}deg)"></i>`;
  return L.divIcon({
    className: "",
    html: `<div class="bus" style="--c:${color}">${arrow}<span>${b.ligne}</span></div>`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
  });
}

// Rouge à 0, orange s'il en reste peu (≤ 2 ou ≤ 20 %), vert sinon ; gris sans relevé.
function bikeIcon(s: BikeStation) {
  const a = s.available;
  const color = a === null ? "#888" : a === 0 ? "#dc2626" : a <= 2 || a <= 0.2 * (s.capacity ?? 0) ? "#f59e0b" : "#16a34a";
  return L.divIcon({
    className: "",
    html: `<div class="bike" style="--c:${color}">${a ?? "?"}</div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });
}

// Rendu seulement quand la popup est ouverte : la prévision n'est chargée que pour la station consultée.
function BikeForecastView({ code }: { code: string }) {
  const { data, error } = usePoll<BikeForecast>(`/api/bikes/${encodeURIComponent(code)}/forecast`, 60_000);
  if (error) return <span className="error">{error}</span>;
  if (!data) return <i>…</i>;
  const profile = data.profile.map((p) => ({ h: time(p.at), v: p.available }));
  return (
    <>
      {data.forecasts.length > 0 && (
        <>Prévision : {data.forecasts.map((f) => `+${f.minutes} min : ${Math.round(f.available)}`).join(" · ")}<br /></>
      )}
      {profile.some((p) => p.v !== null)
        ? (
          <LineChart width={240} height={90} data={profile} margin={{ top: 8, right: 4, bottom: 0, left: -28 }}>
            <XAxis dataKey="h" tick={{ fontSize: 9 }} interval={5} />
            <YAxis tick={{ fontSize: 9 }} allowDecimals={false} />
            <ChartTooltip formatter={(v) => [`${v} vélos`, "habituel"]} />
            <ChartLine dataKey="v" dot={false} stroke="#16a34a" isAnimationActive={false} />
          </LineChart>
        )
        : <i className="muted">Pas encore d'historique</i>}
    </>
  );
}

type Next = { stop: null } | {
  stop: { code: string; nom: string };
  model: { eta_at: string; from_optymo: boolean } | null;
  optymo: { eta_at: string } | null; // annonce de ce bus (alignée côté serveur), absente si Optymo ne le liste pas
};

const inMin = (iso: string) => `${time(iso)} (${Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60_000))} min)`;

// Rendu seulement quand la popup est ouverte : n'interroge l'API que pour le bus consulté.
function NextStop({ pupitre }: { pupitre: string }) {
  const { data, error } = usePoll<Next>(`/api/bus/${encodeURIComponent(pupitre)}/next`, 15_000);
  if (error) return <span className="error">{error}</span>;
  if (!data) return <i>…</i>;
  if (!data.stop) return <i>Prochain arrêt inconnu</i>;
  return (
    <>
      Prochain arrêt : <b>{data.stop.nom}</b><br />
      Optymo : {data.optymo ? inMin(data.optymo.eta_at) : "—"}<br />
      Modèle : {data.model ? inMin(data.model.eta_at) : "—"}
      {data.model?.from_optymo && <span className="muted"> (bus à l'arrêt : horaire Optymo)</span>}
    </>
  );
}

type Props = { lines: Line[]; colors: Record<string, string>; onStop: (code: string) => void; onReportBike: () => void };

export default function MapView({ lines, colors, onStop, onReportBike }: Props) {
  const { data: buses, error } = usePoll<Bus[]>("/api/bus", 15_000);
  const { data: stops } = usePoll<Stop[]>("/api/stops");
  const { data: bikes } = usePoll<BikeStation[]>("/api/bikes", 60_000);
  const [showBuses, setShowBuses] = useState(true);
  const [showBikes, setShowBikes] = useState(false);
  const [showSub, setShowSub] = useState(false);
  // Lignes suburbaines : tracés "SN…" chez Optymo (urbain : "UN…").
  const sub = new Set(lines.filter((l) => l.shape_id.startsWith("SN")).map((l) => l.ligne));

  return (
    <div className="map-wrap">
      <MapContainer center={[47.638, 6.86]} zoom={13} className="map">
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />
        {lines.filter((l) => showSub || !sub.has(l.ligne)).map((l) => (
          <Polyline key={l.shape_id} positions={l.path.map((p) => [Number(p.lat), Number(p.lng)])}
            pathOptions={{ color: colors[l.ligne], weight: 4, opacity: 0.6 }} />
        ))}
        {stops?.map((s) => (
          <CircleMarker key={s.code} center={[s.lat, s.lng]} radius={4}
            pathOptions={{ color: "#333", weight: 1, fillColor: "#fff", fillOpacity: 1 }}
            eventHandlers={{ click: () => onStop(s.code) }}>
            <Tooltip>{s.nom}</Tooltip>
          </CircleMarker>
        ))}
        {showBuses && buses?.filter((b) => showSub || !sub.has(b.ligne)).map((b) => (
          <Marker key={b.pupitre} position={[b.lat, b.lng]} icon={busIcon(b, colors[b.ligne] ?? "#888")}>
            <Popup>
              Ligne {b.ligne} → <b>{b.course}</b><br />
              Position de {time(b.horodate)} · véhicule {b.pupitre}<br />
              <NextStop pupitre={b.pupitre} />
            </Popup>
          </Marker>
        ))}
        {showBikes && bikes?.map((s) => (
          <Marker key={s.code} position={[s.lat, s.lng]} icon={bikeIcon(s)}>
            <Popup minWidth={250}>
              <b>{s.nom}</b><br />
              {s.available === null ? "Pas encore de relevé" : `${s.available}/${s.capacity} vélos · mis à jour à ${time(s.updated_at!)}`}<br />
              <BikeForecastView code={s.code} />
              <button className="link" onClick={onReportBike}>Signaler un problème de vélo</button>
            </Popup>
          </Marker>
        ))}
      </MapContainer>
      <div className="map-info">
        {error ? <span className="error">{error}</span> : `${buses?.length ?? 0} bus en service`}
        {" · "}
        <label>
          <input type="checkbox" checked={showBuses} onChange={(e) => setShowBuses(e.target.checked)} /> Bus
        </label>
        {" "}
        <label>
          <input type="checkbox" checked={showSub} onChange={(e) => setShowSub(e.target.checked)} /> Suburbain
        </label>
        {" "}
        <label>
          <input type="checkbox" checked={showBikes} onChange={(e) => setShowBikes(e.target.checked)} /> Vélos
        </label>
      </div>
    </div>
  );
}
