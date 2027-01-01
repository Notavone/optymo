import { HttpError, store, stored } from "./api.ts";

/** Ce que le site lit d'une position. L'application ne donne pas les autres champs du navigateur. */
export type Coords = Pick<GeolocationCoordinates, "latitude" | "longitude" | "accuracy" | "speed">;
type Failure = { code?: string; message: string };
type Plugins = {
  BackgroundGeolocation: {
    addWatcher(o: { requestPermissions: boolean; backgroundTitle?: string; backgroundMessage?: string }, read: (p: Coords | null, e?: Failure) => void): string;
    removeWatcher(o: { id: string }): Promise<void>;
    openSettings(): Promise<void>;
  };
  LocalNotifications: {
    checkPermissions(): Promise<{ display: string }>;
    requestPermissions(): Promise<{ display: string }>;
    createChannel(o: { id: string; name: string; importance: number }): Promise<void>;
    schedule(o: { notifications: { id: number; title: string; body: string; [option: string]: unknown }[] }): Promise<unknown>;
    cancel(o: { notifications: { id: number }[] }): Promise<void>;
  };
  App: {
    addListener(e: "backButton", f: (o: { canGoBack: boolean }) => void): void;
    minimizeApp(): Promise<void>;
    getInfo(): Promise<{ version: string }>;
  };
  SystemBars: { setStyle(o: { style: "DARK" | "LIGHT" }): Promise<void> };
  CapacitorHttp: { request(o: object): Promise<{ status: number; data: unknown }> };
  /** La bulle de l'iPhone (mobile/ios/App/App/TripActivity.swift). `icon` : sans ligne de bus. */
  TripActivity: {
    show(o: { at: Date; text: string; ligne?: string; color?: string; ink?: string; icon: "bus" | "velo" | "pied" }): Promise<void>;
    end(): Promise<void>;
  };
};
type Shell = { isNativePlatform(): boolean; getPlatform(): string; isPluginAvailable(name: string): boolean; Plugins: Plugins };

const shell = (window as { Capacitor?: Shell }).Capacitor;
const plugin = <K extends keyof Plugins>(name: K) => shell?.isPluginAvailable(name) ? shell.Plugins[name] : undefined;
/**
 * L'application Android ou iPhone (dossier `mobile/`) : ce même site, ouvert dans une coque Capacitor qui pose les fonctions du
 * téléphone sur `window.Capacitor`. null dans un navigateur et sur l'écran d'accueil, où rien ne change. Le site est plus récent que
 * les applications installées : chaque fonction peut manquer.
 */
export const native = shell?.isNativePlatform()
  ? {
    ios: shell.getPlatform() === "ios",
    app: plugin("App"),
    position: plugin("BackgroundGeolocation"),
    notifications: plugin("LocalNotifications"),
    bars: plugin("SystemBars"),
    http: plugin("CapacitorHttp"),
    activity: plugin("TripActivity"),
  }
  : null;
// Android : sur la première page, Retour quitte l'application, comme partout ; le suivi continue.
if (native && !native.ios) {
  const { app } = native;
  app?.addListener("backButton", ({ canGoBack }) => { if (canGoBack) history.back(); else app.minimizeApp(); });
}

// Le téléphone continue de lire la position après un rechargement de la page : ses lectures en cours sont notées, pour les arrêter.
const KEY = "optymo-positions";
const running = new Set<string>();
let allowed = false;
/** Une position a été lue depuis l'ouverture : l'accord est donné. */
export const located = () => allowed;
// Le téléphone répond la même chose, accord refusé ou jamais demandé : un refus se note quand la demande vient d'être faite.
const REFUSED = "optymo-position-refusee";
let refused = stored<boolean>(REFUSED) ?? false;
const setRefused = (v: boolean) => { if (v !== refused) store(REFUSED, refused = v); };
const keep = () => sessionStorage.setItem(KEY, JSON.stringify([...running]));
const remove = (id: string) => {
  native!.position!.removeWatcher({ id });
  running.delete(id);
  keep();
};
if (native?.position) (JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as string[]).forEach(remove);

/**
 * Lit la position du téléphone en continu (`native.position` requis) et rend de quoi arrêter. `ask` : demande l'accord s'il manque ;
 * sans `note`, l'iPhone le demande « lorsque l'app est active ». `note` : continue écran éteint, avec ce texte en notification
 * permanente sur Android. Sans accord, la lecture s'arrête : `NOT_ASKED` s'il n'a pas encore été demandé, `NOT_AUTHORIZED` s'il est
 * refusé ou la position coupée sur le téléphone. Une autre erreur est passagère.
 */
export function watchPosition(read: (c: Coords) => void, fail: (e: Failure) => void, { ask = false, note }: { ask?: boolean; note?: string } = {}) {
  let id: string | null = null, closed = false;
  const stop = () => {
    closed = true;
    const end = () => { if (id) remove(id); id = null; };
    // Application à peine ouverte : Android planterait si son service n'est pas prêt. Il le dit d'abord (« Service not running. »).
    // Ensuite sans minuterie : elle ne partirait qu'au retour à l'écran, et la position serait lue jusque-là.
    if (allowed) end(); else setTimeout(end, 1000);
  };
  const start = () => {
    if (closed) return;
    const own = id = native!.position!.addWatcher(
      { requestPermissions: ask, ...(note !== undefined && { backgroundTitle: "Trajet suivi", backgroundMessage: note }) },
      (p, e) => {
        if (e?.message === "Service not running.") {
          running.delete(own);
          id = null;
          setTimeout(start, 500);
        } else if (closed) return;
        else if (e) {
          if (e.code !== "NOT_AUTHORIZED") return fail(e);
          stop();
          if (ask || allowed) setRefused(true); // `allowed` : retiré depuis, dans les réglages
          fail({ code: refused ? e.code : "NOT_ASKED", message: e.message });
        } else if (p) {
          allowed = true;
          setRefused(false);
          read({ ...p, accuracy: p.accuracy ?? Infinity });
        }
      },
    );
    running.add(own);
    keep();
  };
  start();
  return stop;
}

/** `postJson` par le téléphone, qui freine les requêtes d'une page à l'arrière-plan. `native.http` requis. */
export async function postHidden<T>(url: string, body: unknown): Promise<T> {
  const { status, data } = await native!.http!.request({
    url: new URL(url, location.href).href, method: "POST", headers: { "Content-Type": "application/json" }, data: body,
    connectTimeout: 15_000, readTimeout: 15_000,
  });
  if (status !== 200) throw new HttpError(status, url);
  return data as T;
}
