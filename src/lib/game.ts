import { useEffect, useState, useSyncExternalStore } from "react";
import type { Duel, Game, WornKind } from "../../shared/game.ts";
import { createListeners, getJson, HttpError, time, usePoll } from "./api.ts";
import { refresh, shapeBuses, useUsername, write } from "./favorites.ts";
import { dropRode, useRode } from "./followed.ts";

// Le jeu (server/game.ts) : l'état du compte, et l'annonce des résultats attendus.

// Points ou paris changés ici : tout ce qui les montre les relit.
let rev = 0;
const { notify, subscribe } = createListeners();
export function gameChanged() { rev++; notify(); }

/** Le jeu du compte connecté ; `data` null sans compte, et tant que la réponse est celle d'un autre. */
export function useGame() {
  const username = useUsername();
  const game = usePoll<Game | null>(username ? "/api/game" : null, 60_000);
  const n = useSyncExternalStore(subscribe, () => rev);
  const mine = game.data?.username === username ? game.data : null;
  useEffect(() => { if (n || (game.at && !mine)) game.reload(); }, [n, username]);
  // Session finie ou compte changé dans un autre onglet : le compte est à relire.
  useEffect(() => { if (username && game.at && !mine) refresh(); }, [game.at]);
  return { username, data: mine, error: game.error };
}

/** Achats de la boutique et des cadres du Lignodex. `refused` : pourquoi le dernier n'a rien donné. */
export function useShop() {
  const username = useUsername();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState("");
  const send = (url: string, body: object) => {
    setBusy(true);
    setRefused("");
    write<Game>(username!, url, body, "POST", (g) => shapeBuses(g.worn.bus))
      .catch((e) => setRefused(e instanceof HttpError && e.status === 422 ? "Le prix ou vos points viennent de changer. Vérifiez, puis recommencez." : "Rien n'a été enregistré. Vérifiez votre connexion, puis réessayez."))
      .finally(() => { setBusy(false); gameChanged(); });
  };
  return {
    busy,
    refused,
    buy: (item: string, price: number) => send("/api/shop", { item, price }),
    wear: (kind: WornKind, item: string | null) => send("/api/shop/wear", { kind, item }),
  };
}

/** Une annonce à lire. `good` : une bonne nouvelle. */
export type News = { key: string; text: string; good: boolean };
type Wait = { url: string; until: number; read: (r: never) => Omit<News, "key"> | null };
// En mémoire : l'appli fermée, un duel se relit sur la page Compte, et la réponse à un signalement n'a plus d'intérêt.
let waits: Wait[] = [], news: News[] = [];
let timer: ReturnType<typeof setInterval> | undefined;
const board = createListeners();
export const useNews = () => useSyncExternalStore(board.subscribe, () => news);
export function dismiss(key: string) { news = news.filter((n) => n.key !== key); board.notify(); }

/** Annonce à montrer aussitôt ; elle remplace la précédente de même `key`. */
export function announce(key: string, text: string) { news = [...news.filter((n) => n.key !== key), { key, text, good: true }]; board.notify(); }

/** Redemande `url` toutes les 10 s jusqu'à ce que `read` en tire une annonce. */
function wait<T>(url: string, minutes: number, read: (r: T) => Omit<News, "key"> | null) {
  waits.push({ url, until: Date.now() + minutes * 60_000, read: read as Wait["read"] });
  timer ??= setInterval(check, 10_000);
}
function check() {
  waits = waits.filter((w) => w.until > Date.now());
  for (const w of waits) {
    getJson<never>(w.url, 8000).then((r) => {
      const found = w.read(r);
      if (!found || !waits.includes(w)) return;
      waits = waits.filter((x) => x !== w);
      news = [...news.filter((n) => n.key !== w.url), { key: w.url, ...found }];
      board.notify();
      gameChanged();
    }).catch(() => {}); // redemandé au tour suivant
  }
  if (!waits.length) { clearInterval(timer); timer = undefined; }
}

/** Le GPS juge dans la minute ; au bout de 15 min, le serveur n'essaie plus. */
export const awaitReport = (id: number, ligne: string) =>
  wait<{ verdict: number | null; points: number }>(`/api/reports/${id}`, 16, ({ verdict, points }) =>
    verdict === null ? null : verdict
      ? { text: `Ligne ${ligne} : signalement confirmé par le GPS.${points ? ` +${points} points.` : ""}`, good: true }
      : { text: `Ligne ${ligne} : le GPS ne confirme pas votre signalement.`, good: false });

/** Ce qu'a donné un duel fini. */
export const duelText = (d: Pick<Duel, "won" | "stake" | "passed_at">) =>
  !d.passed_at
    ? "Bus non vu à l'arrêt par le GPS : mise rendue."
    : `Bus passé à ${time(d.passed_at)}. ${d.won! > d.stake ? `Gagné : ${d.won} points !` : d.won ? "Plus près qu'un seul des deux : mise rendue." : "Perdu."}`;
export const awaitDuel = (id: number, ligne: string) =>
  wait<Duel>(`/api/duels/${id}`, 120, (d) => d.won === null ? null : { text: `Duel, ligne ${ligne}. ${duelText(d)}`, good: d.won > d.stake });

/** Ajoute au compte les voyages confirmés des trajets suivis, puis les efface de l'appareil. Compte quitté : plus aucune annonce. */
export function useGameAccount() {
  const username = useUsername(), trips = useRode();
  useEffect(() => () => { if (username) { waits = []; news = []; board.notify(); } }, [username]);
  useEffect(() => {
    if (!trips.length || username === undefined) return;
    if (username === null) return dropRode(trips); // sans compte, rien n'est gardé
    write(username, "/api/rides", { trips }, "POST", () => dropRode(trips)).then(gameChanged)
      .catch(() => {}); // réseau coupé : réessayé à la prochaine ouverture
  }, [trips, username]);
}

const percents = new Intl.NumberFormat("fr-FR", { style: "percent" });
export const share = (x: number) => percents.format(x);
