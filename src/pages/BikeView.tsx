import { useState } from "react";
import { type BikeStation, norm, usePoll } from "../lib/api.ts";
import DefectReport from "../components/DefectReport.tsx";
import { useFavorites } from "../lib/favorites.ts";
import { go, href } from "../lib/route.ts";
import StationDetail, { Docks } from "../components/StationDetail.tsx";
import { card, FavoriteButton, Icon, SearchField, secondary, Star, TwoPanes } from "../components/ui.tsx";

/** « 3 places annoncées » pour rendre un vélo. */
function freeText(s: BikeStation) {
  const n = Math.max(0, (s.capacity ?? 0) - (s.available ?? 0));
  return n ? `${n} place${n > 1 ? "s" : ""} annoncée${n > 1 ? "s" : ""}` : "Plus de place annoncée";
}

function StationRow({ s, fav, current }: { s: BikeStation; fav: boolean; current: boolean }) {
  return (
    <a href={href("velos", "station", s.code)} aria-current={current || undefined}
      className="block px-3 py-2.5 -outline-offset-2 hover:bg-azur-50 aria-current:bg-azur-100">
      <span className="flex items-baseline justify-between gap-3">
        <span className="flex min-w-0 items-center gap-1.5 font-semibold">{fav && <Star on className="size-4" />}{s.nom}</span>
        <span className="shrink-0 text-sm text-ardoise">
          <b className="font-display text-lg text-encre">{s.available ?? "?"}</b> sur {s.capacity ?? "?"}
        </span>
      </span>
      <Docks s={s} className="mt-1 h-2" />
      {fav && s.available !== null && <span className="mt-1 block text-sm text-ardoise">{freeText(s)}</span>}
    </a>
  );
}

function Stations({ code }: { code: string | null }) {
  const [q, setQ] = useState("");
  const { data: stations, error } = usePoll<BikeStation[]>("/api/bikes", 60_000);
  const favorites = useFavorites().bikes;
  const current = stations?.find((s) => s.code === code);
  const all = stations ?? [];
  const favs = favorites.flatMap((c) => all.find((s) => s.code === c) ?? []);
  const matches = all.filter((s) => norm(s.nom).includes(norm(q.trim())));
  const read = all.filter((s) => s.available !== null);
  const bikes = read.reduce((n, s) => n + s.available!, 0);
  const empty = all.filter((s) => s.available === 0).map((s) => s.nom);

  const rows = (list: BikeStation[]) => (
    <ul className="divide-y divide-trait overflow-hidden rounded-md bg-surface">
      {list.map((s) => <li key={s.code}><StationRow s={s} fav={favorites.includes(s.code)} current={s.code === code} /></li>)}
    </ul>
  );
  const list = (
    <div className="space-y-5">
      <SearchField value={q} onChange={setQ} label="Rechercher une station" placeholder="Rechercher une station"
        onEnter={() => { if (matches[0]) { go("velos", "station", matches[0].code); setQ(""); } }} />
      {error && <p className="text-vide" role="alert">Impossible de charger les stations. Nouvel essai dans une minute.</p>}
      {!q && favs.length > 0 && <section><h3 className="mb-2 text-lg">Vos favoris</h3>{rows(favs)}</section>}
      <section>
        <h3 className="mb-2 text-lg">{q ? `${matches.length} station${matches.length > 1 ? "s" : ""}` : "Toutes les stations"}</h3>
        {stations && matches.length === 0 && <p className="text-ardoise">Aucune station ne porte ce nom. Essayez avec moins de lettres.</p>}
        {rows(matches)}
      </section>
    </div>
  );
  const detail = current
    ? (
      <article className="space-y-4 lg:sticky lg:top-6">
        <a href={href("velos")} className="inline-flex min-h-11 items-center gap-1 font-semibold text-azur-700 lg:hidden"><Icon name="back" />Toutes les stations</a>
        <div className={card}>
          <header className="mb-3 flex items-start justify-between gap-3">
            <h2 className="pt-1 text-3xl leading-tight">{current.nom}</h2>
            <FavoriteButton kind="bikes" code={current.code} name={current.nom} />
          </header>
          <StationDetail key={current.code} s={current} />
          <a className={`${secondary} mt-5`} href={href("carte", "velo", current.code)}><Icon name="carte" />Voir sur la carte</a>
        </div>
      </article>
    )
    : code && stations
    ? <p className={card}>Cette station n'existe pas ou plus. <a className="font-semibold text-azur-700 underline" href={href("velos")}>Voir toutes les stations</a></p>
    : stations && (
      <div className={`${card} grid min-h-80 place-content-center justify-items-center gap-3 text-center lg:sticky lg:top-6`}>
        <h2 className="text-3xl">{read.length ? `${bikes} vélos disponibles` : "Pas de relevé récent"}</h2>
        <p className="max-w-sm text-ardoise">
          {read.length > 0 && `dans ${read.length} stations. `}{empty.length > 0 && `En ce moment, plus aucun vélo à : ${empty.join(", ")}.`}
        </p>
        <p className="max-w-sm text-ardoise">Choisissez une station pour voir ses prévisions et ses habitudes.</p>
      </div>
    );
  return <TwoPanes list={list} detail={detail} open={code !== null} />;
}

export default function BikeView({ parts }: { parts: string[] }) {
  const reporting = parts[0] === "signaler";
  const tab = (to: string, label: string, on: boolean) => (
    <a href={to} aria-current={on ? "page" : undefined}
      className="flex min-h-12 items-center border-b-4 border-transparent font-semibold text-ardoise -outline-offset-2 hover:text-encre aria-[current=page]:border-azur-600 aria-[current=page]:text-encre">{label}</a>
  );
  return (
    <>
      <nav aria-label="Vélos" className="border-b border-trait bg-surface">
        <div className="mx-auto flex max-w-6xl gap-6 px-4">
          {tab(href("velos"), "Trouver un vélo", !reporting)}
          {tab(href("velos", "signaler"), "Signaler un problème", reporting)}
        </div>
      </nav>
      {reporting
        ? <div className="mx-auto max-w-2xl p-4 lg:py-6"><DefectReport bike={parts[1] ?? null} /></div>
        : <Stations code={parts[0] === "station" ? parts[1] ?? null : null} />}
    </>
  );
}
