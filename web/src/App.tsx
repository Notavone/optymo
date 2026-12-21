import { useState } from "react";
import { type Line, usePoll } from "./api.ts";
import BikeView from "./BikeView.tsx";
import DataView from "./DataView.tsx";
import MapView from "./MapView.tsx";
import StopView from "./StopView.tsx";

const TABS = { map: "Carte", stop: "Arrêt", bike: "Vélo", data: "Données" } as const;
type Tab = keyof typeof TABS;

export default function App() {
  const [tab, setTab] = useState<Tab>("map");
  const [stop, setStop] = useState<string | null>(null);
  const [bike, setBike] = useState<string | null>(null);
  const { data: lines } = usePoll<Line[]>("/api/lines");
  // Couleur par numéro de ligne, partagée par les trois vues.
  const colors = Object.fromEntries((lines ?? []).map((l) => [l.ligne, `#${l.color}`]));

  return (
    <div className="app">
      <header>
        <h1>Optymo</h1>
        <nav>
          {(Object.keys(TABS) as Tab[]).map((t) => (
            <button key={t} className={t === tab ? "active" : ""} onClick={() => setTab(t)}>{TABS[t]}</button>
          ))}
        </nav>
      </header>
      <main>
        {tab === "map" && <MapView lines={lines ?? []} colors={colors} onStop={(c) => { setStop(c); setTab("stop"); }}
          onReportBike={() => setTab("bike")} />}
        {tab === "stop" && <StopView code={stop} onSelect={setStop} colors={colors} />}
        {tab === "bike" && <BikeView bike={bike} onBike={setBike} />}
        {tab === "data" && <DataView />}
      </main>
    </div>
  );
}

export function Badge({ ligne, colors }: { ligne: string; colors: Record<string, string> }) {
  return <span className="badge" style={{ background: colors[ligne] ?? "#888" }}>{ligne}</span>;
}
