import { useEffect, useRef, useSyncExternalStore } from "react";
import { type CallKind, liveText, nextLeave } from "../../shared/depart.ts";
import { nextRing, ringText } from "../../shared/rides.ts";
import { type BusLeg, nextStep, type Trip, type TripAnswer } from "../../shared/trips.ts";
import { type Colors, inkOn, lineColor } from "../components/ui.tsx";
import { createListeners, onReturn, stored, time } from "./api.ts";
import { followedNow, onFollowed, updateFollowed } from "./followed.ts";
import { locate } from "./geolocate.ts";
import { type Coords, located, native, watchPosition } from "./native.ts";

// Application seulement (native.ts) : pendant le trajet suivi, la position du téléphone est lue même écran éteint, et l'application
// prévient elle-même du départ et de la descente. Hors de React : changer de page ne l'arrête pas. La position ne quitte pas l'appareil.
const BEFORE_MS = 30 * 60_000; // avant le départ
// Après l'arrivée : ensuite, plus aucune étape n'est confirmée (shared/rides.ts).
// shortcut: un bus en retard de plus de 10 min et sans heure en direct n'a pas d'alerte, compter `ring.late` si cela se produit.
const AFTER_MS = 10 * 60_000;
const EVERY_MS = 5_000;
const FRESH_MS = 3 * 60_000; // des heures plus vieilles ne sont plus dites « en direct », comme STALE_MS de server/departAlerts.ts
const CHANNEL = "descente", DEPART = "depart"; // Android
// Numéros des notifications : rang de l'étape + 1 pour une descente (5 bus et leurs marches au plus), puis celles du départ.
const IDS: Record<CallKind, number> = { ouvrez: 101, preparez: 102, partez: 103, retard: 104, rate: 105 };
const ALL = [...Array.from({ length: 20 }, (_, i) => i + 1), ...Object.values(IDS)].map((id) => ({ id }));

/** `ask` : pas encore demandé, ou demandé à nouveau par le téléphone ; `refused` : refusé, ou position coupée sur le téléphone. */
export type Permission = "granted" | "ask" | "refused";
/** `state` : `wait`, aucune position lue encore ; `blocked`, sans accord. `position` et `alerts` : donnés tant qu'on n'a pas su le contraire. */
type Tracking = { state: "off" | "wait" | "on" | "blocked"; position: Permission; alerts: Permission };
let tracking: Tracking = { state: "off", position: "granted", alerts: "granted" };
const { notify, subscribe } = createListeners();
const set = (t: Partial<Tracking>) => { tracking = { ...tracking, ...t }; notify(); };
export const useTracking = () => useSyncExternalStore(subscribe, () => tracking);

let stop: (() => void) | null = null, asking = false, last = 0, clean = false;
let kept: Trip | null = null; // le trajet suivi, à ses dernières heures connues
const readers = new Set<(c: Coords) => void>();
/** Appelle `read` à chaque position du trajet suivi, toutes les 5 s au plus. Jamais dans un navigateur. */
export function useTracked(read: (c: Coords) => void) {
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    const call = (c: Coords) => latest.current(c);
    readers.add(call);
    return () => { readers.delete(call); };
  }, []);
}

/** `note` : notification permanente d'Android. Elle ne change qu'avec une nouvelle lecture, lancée avant d'arrêter l'ancienne. */
function watch(note: string, ask = false) {
  const old = stop;
  stop = watchPosition((c) => {
    if (Date.now() - last < EVERY_MS) return;
    last = Date.now();
    if (tracking.state !== "on") set({ state: "on", position: "granted" });
    sync(); // les minuteries de la page peuvent dormir : la fin du suivi se vérifie aussi ici
    if (stop) readers.forEach((f) => f(c));
  }, (e) => {
    if (!lack(e)) return;
    stop = null;
    set({ state: "blocked" });
  }, { note, ask });
  old?.();
}

/** Note l'accord donné ou non aux notifications, et dit s'il l'est. « prompt » : jamais demandé. */
function allow({ display }: { display: string }) {
  const alerts = display === "granted" ? "granted" : display === "prompt" ? "ask" : "refused";
  if (alerts !== tracking.alerts) set({ alerts });
  return alerts === "granted";
}
/** Note que la position n'est pas permise, si c'est bien la raison de cet échec. */
function lack({ code }: { code?: string }) {
  const position = code === "NOT_ASKED" ? "ask" : code === "NOT_AUTHORIZED" ? "refused" : null;
  if (position && position !== tracking.position) set({ position });
  return position !== null;
}
/** Lit la position une fois, pour savoir si elle est permise. */
const look = (ask: boolean) => locate(ask).then(() => { if (tracking.position !== "granted") set({ position: "granted" }); }, lack);
/** Relit les accords, que les réglages du téléphone peuvent changer. Pendant le suivi, sa lecture dit déjà la position. */
function check() {
  native!.notifications?.checkPermissions().then(allow);
  if (followedNow() && !stop && !asking) look(false);
}

/** Lance ou arrête le suivi selon l'heure. `ask` : demande la position si elle ne l'est pas encore (`askTracking`). */
function sync(ask = false) {
  const f = followedNow(), now = Date.now(), { notifications } = native!;
  const over = !f || now > Date.parse(f.end) + AFTER_MS;
  // Aussi sans position lue : les alertes d'un départ lointain sont déjà programmées. Tout de suite, sans relire ce qui l'est : un
  // autre trajet peut être suivi dans la foulée.
  if (over && !clean) {
    kept = null;
    notifications?.cancel({ notifications: ALL }).catch(() => {});
  }
  clean = over;
  if (over || now < Date.parse(f.start) - BEFORE_MS) {
    if (!stop && tracking.state === "off") return; // « blocked » : la bulle peut rester d'avant le refus
    stop?.();
    stop = null;
    told = "";
    set({ state: "off" });
    native!.activity?.end();
  } else if (!stop && !asking && !document.hidden) {
    watch(`Arrivée prévue à ${time(f.end)}`, ask);
    if (tracking.state === "off") set({ state: "wait" });
  }
}

/** Au clic : demande les notifications. */
export async function askAlerts() {
  await native?.notifications?.requestPermissions().then(allow).catch(() => {});
  if (kept) remind(kept); // affiché pendant la demande
}

/**
 * Au clic : demande les notifications, puis la position, seulement « lorsque l'app est active ». Sur Android, le suivi la demande et
 * attend la première, même si l'écran s'éteint aussitôt. L'iPhone demanderait alors « toujours » : une lecture à part passe d'abord.
 */
export async function askTracking() {
  const { ios } = native!;
  asking = true;
  await askAlerts();
  if (ios && !located()) await look(true);
  asking = false;
  sync(!ios);
  if (kept) remind(kept);
  if (!stop && !ios) await look(true); // départ lointain : l'accord se demande quand même au clic
}

let told = "";
/** Montre l'étape suivante dans la bulle de l'iPhone ou la notification d'Android. `nextStep` ne nomme ni Maison ni Travail. */
function tell({ at, text, leg }: NonNullable<ReturnType<typeof nextStep>>) {
  const note = `${time(at)} : ${text}`, { ios, activity } = native!;
  const next = ios ? at + text : note;
  if (next === told) return;
  told = next;
  if (!ios) return watch(note);
  const color = leg.kind === "bus" ? lineColor(stored<Colors>("optymo-couleurs") ?? {}, leg.ligne) : null;
  activity?.show({
    at: new Date(at), text, icon: ({ bus: "bus", bike: "velo", own: "velo", walk: "pied" } as const)[leg.kind],
    ...(leg.kind === "bus" && color && { ligne: leg.ligne, color, ink: inkOn(color) }),
  }).catch(() => { if (told === next) told = ""; }); // refusée, ou application à l'arrière-plan : à retenter
}

/**
 * Trajet suivi, même des heures avant : programme les alertes de départ (`nextLeave`) et les déplace avec les prévisions. Sans accord,
 * rien ne part ni n'est noté : programmer le demanderait, hors de tout clic.
 */
export function remind(trip: Trip) {
  if (!native?.notifications || !followedNow()) return;
  kept = trip;
  if (asking) return;
  const { ios, notifications } = native;
  notifications.checkPermissions().then((p) => {
    const f = followedNow();
    if (!allow(p) || !f || kept !== trip) return;
    // Android peut retarder une notification programmée : pendant le suivi, elle part au moment voulu. Celle programmée, à la même
    // place, sert si l'application est fermée : un peu plus tard, pour ne pas sonner deux fois.
    const { leave, calls } = nextLeave(f.leave ?? null, trip, Date.now(), ios || !stop);
    if (leave !== f.leave) updateFollowed({ leave });
    if (calls.length) return notifications.schedule({
      notifications: calls.map(({ kind, at, title, body }) => ({
        id: IDS[kind], title, body, ...(at !== null && { schedule: { at: new Date(ios ? at : at + 30_000), allowWhileIdle: true } }),
        ...(ios ? { sound: "default", foreground: true } : { channelId: DEPART, isExactNotification: false }),
      })),
    });
  }).catch(() => {});
}

/**
 * Trajet suivi : montre l'étape suivante et prévient de la descente (`nextRing`), d'après une position. null avant la première : la
 * bulle de l'iPhone ne peut apparaître qu'application à l'écran. `known` : quand ces heures ont été calculées.
 */
export function guide(trip: Trip, paths: TripAnswer["paths"], known: number, coords: Coords | null) {
  if (!stop) return; // toujours le cas dans un navigateur, où `native` est null
  const now = Date.now(), { ios, notifications } = native!;
  if (!coords && !ios) return;
  const step = nextStep(trip, now);
  tell(step ? { ...step, text: liveText(step, trip.legs, now - known < FRESH_MS) } : { at: trip.end, text: "arrivée", leg: trip.legs.at(-1)! });
  const old = followedNow()?.ring ?? null;
  const at = coords && { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy };
  const ring = nextRing(old, { trip, paths }, at, now);
  if (!ring || ring === old) return;
  updateFollowed({ ring });
  const id = ring.leg + 1;
  // Descendu sans que la position ait suivi : l'alerte de ce bus, encore programmée, sonnerait trop tard.
  if (ios && old?.state === "planned" && old.leg !== ring.leg) notifications?.cancel({ notifications: [{ id: old.leg + 1 }] });
  // L'iPhone peut endormir l'application : l'alerte y est programmée, et sonne à la dernière heure connue. Android la garde éveillée,
  // mais peut retarder une notification programmée : elle part au moment voulu.
  if (ring.state === (ios ? "planned" : "rung")) {
    // Sans accord, programmer le demanderait, hors de tout clic : c'est le rôle de `askTracking`.
    notifications?.checkPermissions().then(({ display }) => display === "granted" && notifications.schedule({
      notifications: [{
        id, ...ringText(trip.legs[ring.leg] as BusLeg, ring),
        ...(ios ? { schedule: { at: new Date(ring.due) }, sound: "default", foreground: true } : { channelId: CHANNEL, isExactNotification: false }), // sinon Android ouvre d'abord le réglage « Alarmes »
      }],
    })).catch(() => {}); // refusées : `useTracking` le dit
  } else if (ios && ring.state === "over") notifications?.cancel({ notifications: [{ id }] });
}

if (native?.position) {
  if (!native.ios) {
    native.notifications?.createChannel({ id: CHANNEL, name: "Descendez au prochain arrêt", importance: 4 });
    native.notifications?.createChannel({ id: DEPART, name: "Départ du trajet suivi", importance: 4 });
  }
  onFollowed(() => sync());
  onReturn(() => { sync(); check(); });
  setInterval(sync, 30_000);
  sync();
  check();
  if (!stop) native.activity?.end(); // restée d'un trajet fini, application fermée
}
