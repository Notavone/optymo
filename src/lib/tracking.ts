import { useEffect, useRef, useSyncExternalStore } from "react";
import { nextRing, ringText } from "../../shared/rides.ts";
import { type BusLeg, nextStep, type Trip, type TripAnswer } from "../../shared/trips.ts";
import { type Colors, inkOn, lineColor } from "../components/ui.tsx";
import { createListeners, onReturn, stored, time } from "./api.ts";
import { followedNow, onFollowed, updateFollowed } from "./followed.ts";
import { locate } from "./geolocate.ts";
import { type Coords, located, native, watchPosition } from "./native.ts";

// Application seulement (native.ts) : pendant le trajet suivi, la position du téléphone est lue même écran éteint, et l'application
// prévient elle-même de la descente. Hors de React : changer de page ne l'arrête pas. La position ne quitte pas l'appareil.
const BEFORE_MS = 30 * 60_000; // avant le départ
// Après l'arrivée : ensuite, plus aucune étape n'est confirmée (shared/rides.ts).
// shortcut: un bus en retard de plus de 10 min et sans heure en direct n'a pas d'alerte, compter `ring.late` si cela se produit.
const AFTER_MS = 10 * 60_000;
const EVERY_MS = 5_000;
const CHANNEL = "descente"; // Android

/** `refused` : position refusée, ou coupée sur le téléphone. `alerts` : les notifications sont permises. */
type Tracking = { state: "off" | "on" | "refused"; alerts: boolean };
let tracking: Tracking = { state: "off", alerts: true };
const { notify, subscribe } = createListeners();
const set = (t: Partial<Tracking>) => { tracking = { ...tracking, ...t }; notify(); };
export const useTracking = () => useSyncExternalStore(subscribe, () => tracking);

let stop: (() => void) | null = null, asking = false, last = 0;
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
    if (tracking.state !== "on") set({ state: "on" });
    sync(); // les minuteries de la page peuvent dormir : la fin du suivi se vérifie aussi ici
    if (stop) readers.forEach((f) => f(c));
  }, (e) => {
    if (e.code !== "NOT_AUTHORIZED") return;
    stop = null;
    set({ state: "refused" });
  }, { note, ask });
  old?.();
}

/** Lance ou arrête le suivi selon l'heure. `ask` : demande la position si elle ne l'est pas encore (`askTracking`). */
function sync(ask = false) {
  const f = followedNow(), now = Date.now(), { notifications } = native!;
  if (!f || now < Date.parse(f.start) - BEFORE_MS || now > Date.parse(f.end) + AFTER_MS) {
    if (!stop && tracking.state === "off") return; // « refused » : une alerte et la bulle peuvent rester d'avant le refus
    stop?.();
    stop = null;
    told = "";
    set({ state: "off" });
    native!.activity?.end();
    notifications?.getPending().then((p) => { if (p.notifications.length) notifications.cancel(p); });
  } else if (!stop && !asking && !document.hidden) {
    watch(`Arrivée prévue à ${time(f.end)}`, ask);
    if (tracking.state === "off") set({ state: "on" });
    notifications?.checkPermissions().then(({ display }) => set({ alerts: display === "granted" }));
  }
}

/**
 * Au clic : demande les notifications, puis la position, seulement « lorsque l'app est active ». Sur Android, le suivi la demande et
 * attend la première, même si l'écran s'éteint aussitôt. L'iPhone demanderait alors « toujours » : une lecture à part passe d'abord.
 */
export async function askTracking() {
  const { ios, notifications } = native!;
  asking = true;
  await notifications?.requestPermissions().catch(() => {});
  if (ios && !located()) await locate().catch(() => {}); // refusée ou introuvable : `sync` le saura
  asking = false;
  sync(!ios);
  if (!stop && !ios) locate().catch(() => {}); // départ lointain : l'accord se demande quand même au clic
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
 * Trajet suivi : montre l'étape suivante et prévient de la descente (`nextRing`), d'après une position. null avant la première : la
 * bulle de l'iPhone ne peut apparaître qu'application à l'écran.
 */
export function guide(trip: Trip, paths: TripAnswer["paths"], coords: Coords | null) {
  if (!stop) return; // toujours le cas dans un navigateur, où `native` est null
  const now = Date.now(), { ios, notifications } = native!;
  if (!coords && !ios) return;
  tell(nextStep(trip, now) ?? { at: trip.end, text: "arrivée", leg: trip.legs.at(-1)! });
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
  if (!native.ios) native.notifications?.createChannel({ id: CHANNEL, name: "Descendez au prochain arrêt", importance: 4 });
  onFollowed(() => sync());
  onReturn(() => sync());
  setInterval(sync, 30_000);
  sync();
  if (!stop) native.activity?.end(); // restée d'un trajet fini, application fermée
}
