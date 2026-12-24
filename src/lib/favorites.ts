import { useSyncExternalStore } from "react";
import { getJson, HttpError, postJson } from "./api.ts";
import { deviceEndpoint, syncDevice } from "./notifications.ts";

export type FavoriteKind = "stops" | "bikes" | "lines";
type Favorites = Record<FavoriteKind, string[]>;
type Account = { username: string; favorites: Favorites };

// Favoris par code d'arrêt et de station, et par nom de ligne : dans ce navigateur (localStorage) et, une fois connecté, dans le compte.
const KEY = "optymo-favorites";

const codes = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
function read(): Favorites {
  try {
    const f = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return { stops: codes(f?.stops), bikes: codes(f?.bikes), lines: codes(f?.lines) };
  } catch {
    return { stops: [], bikes: [], lines: [] };
  }
}

let current = read();
// Pseudo connecté ; null : sans compte ; undefined : pas encore su.
let username: string | null | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

// Un autre onglet a changé les favoris.
addEventListener("storage", (e) => {
  if (e.key === KEY || e.key === null) { current = read(); notify(); }
});

function save(favorites: Favorites) {
  current = favorites;
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Stockage refusé (navigation privée) : les favoris durent le temps de la visite.
  }
  notify();
}

const withCode = (kind: FavoriteKind, code: string, on: boolean): Favorites => {
  const rest = current[kind].filter((c) => c !== code);
  return { ...current, [kind]: on ? [...rest, code] : rest };
};

// Écritures envoyées une par une, dans l'ordre des clics. `rev` : écarte une lecture du compte partie avant un changement.
let queue: Promise<unknown> = Promise.resolve();
let rev = 0;
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  rev++;
  const p = queue.then(job);
  queue = p.catch(() => {});
  return p;
}

/** Relit le compte : au démarrage, puis au retour sur l'onglet (favoris changés sur un autre appareil). */
async function refresh() {
  await queue;
  const before = rev;
  try {
    const a = await getJson<Account | null>("/api/auth/me");
    if (rev !== before) return;
    if (username && !a) syncDevice(); // session finie : l'appareil quitte le compte
    username = a?.username ?? null;
    a ? save(a.favorites) : notify();
  } catch {
    if (username === undefined) setTimeout(refresh, 10_000);
  }
}
refresh();
addEventListener("focus", refresh);

export function toggleFavorite(kind: FavoriteKind, code: string) {
  const on = !current[kind].includes(code);
  save(withCode(kind, code, on));
  if (username === null) return;
  enqueue(() =>
    on
      ? postJson("/api/favorites", { [kind]: [code] })
      : postJson(`/api/favorites/${kind}/${encodeURIComponent(code)}`, {}, "DELETE")
  ).catch((e) => {
    // Sans compte ou session expirée : le favori reste dans ce navigateur. Sinon, il n'est pas enregistré : on l'annule.
    if (e instanceof HttpError && e.status === 401) { username = null; notify(); syncDevice(); }
    else save(withCode(kind, code, !on));
  });
}

/** Connexion ou inscription ; les favoris de ce navigateur s'ajoutent à ceux du compte. */
export const signIn = (action: "login" | "register", name: string, password: string) =>
  enqueue(async () => {
    const a = await postJson<Account>(`/api/auth/${action}`, { username: name, password, favorites: current });
    username = a.username;
    save(a.favorites);
    syncDevice();
  });

/** Déconnexion ; les favoris restent dans le compte et quittent ce navigateur, qui n'en reçoit plus les alertes. */
export const signOut = () =>
  enqueue(async () => {
    await postJson("/api/auth/logout", { endpoint: await deviceEndpoint() });
    // Un abonnement en cours a pu finir juste avant, sur l'ancienne session ; après, elle est fermée et ne rattache plus rien.
    syncDevice();
    username = null;
    save({ stops: [], bikes: [], lines: [] });
  });

export const useFavorites = () => useSyncExternalStore(subscribe, () => current);
export const useUsername = () => useSyncExternalStore(subscribe, () => username);
