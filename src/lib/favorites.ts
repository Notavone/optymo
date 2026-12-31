import { useSyncExternalStore } from "react";
import type { PlaceKind, Repeat, SavedPlaces, SavedRepeat } from "../../shared/trips.ts";
import { createListeners, getJson, HttpError, postJson } from "./api.ts";
import { forget, unprove } from "./followed.ts";
import { deviceEndpoint, syncDevice } from "./notifications.ts";

export type FavoriteKind = "stops" | "bikes" | "lines";
type Favorites = Record<FavoriteKind, string[]>;
type Account = { username: string; favorites: Favorites; places: SavedPlaces; repeats: SavedRepeat[]; bus: string | null };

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
// Maison, Travail et trajets réguliers : en mémoire seulement, jamais dans ce navigateur, où ils survivraient au compte.
const NO_PLACES: SavedPlaces = { maison: null, travail: null }, NO_REPEATS: SavedRepeat[] = [];
let places = NO_PLACES, repeats = NO_REPEATS;
/** Forme des bus achetée par le compte (« bus:losange ») : `styles.css` les dessine d'après cet attribut. */
export function shapeBuses(bus: string | null | undefined) {
  if (bus) document.documentElement.dataset.bus = bus;
  else delete document.documentElement.dataset.bus;
}
function setAccount(a: Account | null) {
  username = a?.username ?? null;
  places = a?.places ?? NO_PLACES;
  repeats = a?.repeats ?? NO_REPEATS;
  shapeBuses(a?.bus);
}
const { notify, subscribe } = createListeners();

// Un autre onglet a changé les favoris.
addEventListener("storage", (e) => {
  if (e.key === KEY || e.key === null) { current = read(); notify(); }
});

// Entre onglets : « compte » (connexion, déconnexion, session finie) ou « lieux » (lieu ou trajet régulier changé).
let tabs: BroadcastChannel | undefined;
try {
  tabs = new BroadcastChannel("optymo-compte");
  tabs.onmessage = (e) => { e.data === "compte" ? accountChanged() : refresh(); };
} catch {
  // Indisponible : le compte est relu au retour sur l'onglet.
}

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

// Écritures envoyées une par une, dans l'ordre des clics. `rev` et `reads` : écartent une lecture du compte partie avant une
// écriture, ou avant une autre lecture.
let queue: Promise<unknown> = Promise.resolve();
let rev = 0, reads = 0;
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  rev++;
  const p = queue.then(job);
  queue = p.catch(() => {});
  return p;
}

/** Relit le compte : au démarrage, puis au retour sur l'onglet (favoris changés sur un autre appareil). */
export async function refresh(): Promise<void> {
  const n = ++reads;
  for (let q; q !== queue;) await (q = queue); // jusqu'à la dernière écriture, y compris celles ajoutées pendant l'attente
  if (n !== reads) return;
  const before = rev;
  try {
    const a = await getJson<Account | null>("/api/auth/me");
    if (n !== reads) return;
    if (rev !== before) return refresh();
    if (username && !a) return expired();
    setAccount(a);
    a ? save(a.favorites) : notify();
  } catch {
    if (n === reads && username === undefined) setTimeout(refresh, 10_000);
  }
}
refresh();
addEventListener("focus", refresh);

/** Session finie : l'appareil et les autres onglets quittent aussi le compte. */
function expired() {
  setAccount(null);
  unprove();
  notify();
  syncDevice();
  tabs?.postMessage("compte");
}
/** Le compte a changé ailleurs : cacher tout de suite les lieux du précédent. `undefined` fait relire jusqu'à une réponse. */
function accountChanged() {
  setAccount(null);
  username = undefined;
  notify();
  refresh();
}

// Dernier favori refusé parce que le compte a changé dans un autre onglet : à dire, l'étoile est revenue en arrière.
let refused = false;
export const useRefused = () => useSyncExternalStore(subscribe, () => refused);
export function dismissRefused() { refused = false; notify(); }

export function toggleFavorite(kind: FavoriteKind, code: string) {
  const owner = username; // celui affiché au moment du clic
  const on = !current[kind].includes(code);
  refused = false;
  save(withCode(kind, code, on));
  if (owner === null) return;
  // Comme pour les lieux (`savePlace`), le serveur compare `username` à la session. Pas encore su : non envoyé.
  enqueue(() =>
    on
      ? postJson("/api/favorites", { username: owner, [kind]: [code] })
      : postJson(`/api/favorites/${kind}/${encodeURIComponent(code)}`, { username: owner }, "DELETE")
  ).catch((e) => {
    const status = e instanceof HttpError ? e.status : 0;
    // Sans compte ou session expirée : le favori reste dans ce navigateur. Sinon, il n'est pas enregistré : on l'annule.
    if (status === 401) return expired();
    refused = status === 409;
    save(withCode(kind, code, !on));
    if (refused) accountChanged();
  });
}

/** Connexion ou inscription ; les favoris de ce navigateur s'ajoutent à ceux du compte. */
export const signIn = (action: "login" | "register", name: string, password: string) =>
  enqueue(async () => {
    const a = await postJson<Account>(`/api/auth/${action}`, { username: name, password, favorites: current });
    setAccount(a);
    save(a.favorites);
    tabs?.postMessage("compte");
    syncDevice();
  });

/** Plus de compte ici : ses favoris quittent ce navigateur. */
function leave() {
  // Un abonnement en cours a pu finir juste avant, sur l'ancienne session ; après, elle est fermée et ne rattache plus rien.
  syncDevice();
  setAccount(null);
  save({ stops: [], bikes: [], lines: [] });
  forget();
  tabs?.postMessage("compte");
}

/** Déconnexion ; les favoris restent dans le compte et quittent ce navigateur, qui n'en reçoit plus les alertes. */
export const signOut = () =>
  enqueue(async () => {
    await postJson("/api/auth/logout", { endpoint: await deviceEndpoint() });
    leave();
  });

/** Écrit dans le compte `owner`, celui affiché au moment du choix, et garde la réponse. Erreur 409 s'il a changé. */
export const write = <T>(owner: string, url: string, body: object, method: "POST" | "DELETE", keep: (saved: T) => void) =>
  enqueue(async () => {
    if (username !== owner) throw new HttpError(409, url);
    try {
      // Le serveur compare `username` à la session : lui seul sait si un autre onglet vient d'en changer.
      const saved = await postJson<T>(url, { username: owner, ...body }, method);
      if (username !== owner) return; // compte changé pendant l'envoi : sa relecture est déjà demandée
      keep(saved);
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) expired();
      if (e instanceof HttpError && e.status === 409) accountChanged();
      throw e;
    }
    notify();
    tabs?.postMessage("lieux");
  });

/** Supprime le compte et tout ce qu'il contient. */
export const deleteAccount = (owner: string, password: string) => write(owner, "/api/auth/me", { password }, "DELETE", leave);

/** Enregistre Maison ou Travail ; null le supprime. */
export const savePlace = (owner: string, kind: PlaceKind, place: SavedPlaces[PlaceKind]) =>
  write<SavedPlaces>(owner, place ? "/api/places" : `/api/places/${kind}`, { kind, ...place }, place ? "POST" : "DELETE", (saved) => { places = saved; });

const keepRepeats = (saved: SavedRepeat[]) => { repeats = saved; };
/** Enregistre un trajet régulier, à la place de `id` s'il est donné. */
export const saveRepeat = (owner: string, repeat: Repeat & Partial<SavedRepeat>) => write(owner, "/api/repeats", repeat, "POST", keepRepeats);
export const removeRepeat = (owner: string, id: number) => write(owner, "/api/repeats", { id }, "DELETE", keepRepeats);

export const useFavorites = () => useSyncExternalStore(subscribe, () => current);
export const useSavedPlaces = () => useSyncExternalStore(subscribe, () => places);
export const useRepeats = () => useSyncExternalStore(subscribe, () => repeats);
export const useUsername = () => useSyncExternalStore(subscribe, () => username);
