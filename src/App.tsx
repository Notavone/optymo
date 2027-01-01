import { useEffect, useMemo, useState } from "react";
import { type Line, store, stored, usePoll, useRetry } from "./lib/api.ts";
import AccountView from "./pages/AccountView.tsx";
import BikeView from "./pages/BikeView.tsx";
import DataView from "./pages/DataView.tsx";
import MapView from "./pages/MapView.tsx";
import { useKeepTimetable } from "./lib/offline.ts";
import { dismissRefused, useRefused } from "./lib/favorites.ts";
import { isFollowed, useFollowed } from "./lib/followed.ts";
import { href, type Tab, TABS, useRoute } from "./lib/route.ts";
import StopView from "./pages/StopView.tsx";
import { restart, useUpdateReady } from "./lib/update.ts";
import FollowBar from "./components/FollowBar.tsx";
import AppUpdate from "./components/AppUpdate.tsx";
import AutoVisit from "./components/AutoVisit.tsx";
import News from "./components/News.tsx";
import { useGameAccount } from "./lib/game.ts";
import { native } from "./lib/native.ts";
import { type Colors, Icon, primary } from "./components/ui.tsx";
import { VERSIONS } from "../shared/versions.ts";

export default function App() {
  const { tab, parts } = useRoute();
  const refused = useRefused();
  const followed = useFollowed();
  const onTrip = tab === "carte" && parts[0] === "trajet" && isFollowed(followed, parts.slice(1));
  const updateReady = useUpdateReady();
  const [later, setLater] = useState(false);
  // Relus chaque heure : Optymo change parfois leurs numéros dans la nuit, et une page restée ouverte ne placerait plus les bus.
  const { data, error, reload } = usePoll<Line[]>("/api/lines", 3600_000);
  useRetry(error !== null, reload);
  const lines = data ?? [];
  // Couleur par numéro de ligne, partagée par toutes les vues ; gardées sur l'appareil, pour les horaires hors connexion.
  const [kept] = useState(() => stored<Colors>("optymo-couleurs"));
  const colors: Colors = useMemo(() => ({ ...kept, ...Object.fromEntries((data ?? []).map((l) => [l.ligne, `#${l.color}`])) }), [data]);
  useEffect(() => { if (data) store("optymo-couleurs", colors); }, [data]);
  useKeepTimetable();
  useGameAccount();

  return (
    <div className="flex h-dvh flex-col pt-[env(safe-area-inset-top)]">
      <header className="order-last flex items-stretch gap-8 bg-azur-900 text-white md:order-first md:px-4">
        <h1 className="hidden items-center gap-2 text-2xl md:flex">
          <img src="/favicon.svg" alt="" className="size-10" />Optymouais
        </h1>
        {/* iPhone (seul à connaître `-webkit-touch-callout`) : le trait du bas n'occupe que la moitié de la marge annoncée. */}
        <nav aria-label="Pages" className="flex flex-1 pb-[env(safe-area-inset-bottom)] max-md:supports-[-webkit-touch-callout:none]:pb-[max(0px,calc(env(safe-area-inset-bottom)-1rem))] md:flex-none md:pb-0">
          {(Object.keys(TABS) as Tab[]).map((t) => (
            <a key={t} href={href(t)} aria-current={t === tab ? "page" : undefined}
              className="flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 border-t-4 border-transparent px-1 text-sm font-semibold text-azur-200 -outline-offset-4 hover:text-white focus-visible:outline-or aria-[current=page]:border-or aria-[current=page]:text-white md:flex-row md:gap-2 md:px-4 md:border-t-0 md:border-b-4 md:pt-1 md:text-base">
              <Icon name={t} />{TABS[t]}
            </a>
          ))}
        </nav>
        <p className="ml-auto hidden self-center text-sm text-azur-200 tabular-nums lg:block"><span className="sr-only">Version </span><span aria-hidden="true">v</span>{VERSIONS[0].version}</p>
      </header>
      <main className="relative min-h-0 flex-1 overflow-auto">
        {tab === "carte" && <MapView lines={lines} colors={colors} parts={parts} />}
        {tab === "arrets" && <StopView code={parts[0] ?? null} lines={lines} colors={colors} />}
        {tab === "velos" && <BikeView parts={parts} />}
        {tab === "donnees" && <DataView />}
        {tab === "compte" && <AccountView page={parts[0]} sub={parts[1]} lines={lines} colors={colors} />}
      </main>
      {followed && !onTrip && <FollowBar key={followed.parts[3]} followed={followed} />}
      <AutoVisit />
      <News />
      <div role="status">
        {native && <AppUpdate />}
        {updateReady && !later && (
          <div className="flex items-center gap-2 border-t border-trait bg-surface py-1 pr-2 pl-4">
            <p className="flex-1">Mise à jour prête.</p>
            <button type="button" onClick={restart} className={primary}>Redémarrer</button>
            <button type="button" aria-label="Plus tard" onClick={() => setLater(true)} className="grid size-11 shrink-0 place-items-center rounded-md hover:bg-azur-50"><Icon name="close" /></button>
          </div>
        )}
      </div>
      {refused && (
        <div role="alert" className="flex items-center gap-3 bg-surface py-1 pr-2 pl-4 text-vide">
          <p className="flex-1">Le compte a changé dans un autre onglet : ce favori n'a pas été modifié. Réessayez si vous le voulez dans ce compte.</p>
          <button type="button" aria-label="Fermer" onClick={dismissRefused} className="grid size-11 shrink-0 place-items-center rounded-md hover:bg-azur-50"><Icon name="close" /></button>
        </div>
      )}
    </div>
  );
}
