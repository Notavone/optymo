import { type LiveMessage, MAX_LIVE } from "../../shared/live.ts";

// Le flux des données en direct (server/live.ts) : un seul pour toute la page. Coupé ou bloqué, `usePoll` redemande lui-même.
const SILENT_MS = 75_000; // deux envois manqués : connexion morte, ou refusée par le serveur

const listeners = new Map<string, Set<(m: LiveMessage) => void>>();
let source: EventSource | null = null;
let opened = ""; // son adresse
let heard = 0;

function open() {
  const paths = [...listeners.keys()].slice(0, MAX_LIVE).sort();
  const url = paths.length ? `/api/live?${new URLSearchParams(paths.map((p) => ["u", p]))}` : "";
  if (url === opened && Date.now() - heard < SILENT_MS) return;
  source?.close();
  source = null;
  opened = url;
  heard = Date.now();
  if (!url) return;
  source = new EventSource(url);
  source.onmessage = (e) => {
    heard = Date.now();
    const m: LiveMessage = JSON.parse(e.data);
    listeners.get(m.url)?.forEach((f) => f(m));
  };
}

let timer: ReturnType<typeof setTimeout> | undefined;
// Un changement de page quitte et rejoint plusieurs routes à la fois : une seule réouverture.
const reopen = () => { clearTimeout(timer); timer = setTimeout(open, 200); };
setInterval(() => { if (opened) open(); }, 15_000);

/** Appelle `f` à chaque message de la route `url`. Rend de quoi arrêter. */
export function subscribe(url: string, f: (m: LiveMessage) => void) {
  const mine = listeners.get(url) ?? new Set();
  listeners.set(url, mine.add(f));
  reopen();
  return () => {
    mine.delete(f);
    if (!mine.size) listeners.delete(url);
    reopen();
  };
}
