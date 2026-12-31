import { BIKE_ALERT, useBikeAlerts } from "./BikeAlert.tsx";
import { useAlerts as useDeparts, when } from "./DepartAlert.tsx";
import { STATE, useAlerts as useGetOffs } from "./GetOffAlert.tsx";
import { card, secondary } from "./ui.tsx";

/** « Mes rappels » de la page Compte : ceux posés à la main sur cet appareil, à annuler sans retrouver leur trajet. */
export default function Reminders() {
  const departs = useDeparts(), getOffs = useGetOffs(), bikes = useBikeAlerts();
  const items = [
    ...departs.alerts.filter((a) => !a.repeat).map(({ id, start, buses: [bus] }) => ({
      key: `depart-${id}`,
      label: bus ? `Départ : ligne ${bus.ligne} de ${when(bus.dep)}, à ${bus.from}` : `Départ : trajet de ${when(start)}`,
      note: null,
      busy: departs.busy,
      cancel: () => departs.cancel(id),
    })),
    ...(getOffs.alerts ?? []).map((a) => ({
      key: `descente-${a.id}`,
      label: `Descente : ${a.stop.nom}`,
      note: a.state === "lost" ? STATE.lost : null,
      busy: getOffs.busy,
      cancel: () => getOffs.cancel(a),
    })),
    ...bikes.alerts.map((a) => ({
      key: `velo-${a.id}`,
      label: `${BIKE_ALERT[a.kind]} à ${a.nom}, jusqu'à ${when(a.until)}`,
      note: null,
      busy: bikes.busy,
      cancel: () => bikes.cancel(a.id),
    })),
  ];
  const errors = [departs.error, getOffs.message?.text, bikes.error].filter(Boolean);
  if (!items.length && !errors.length) return null;
  return (
    <section className={`${card} mt-4`} aria-labelledby="rappels">
      <h2 id="rappels" className="text-2xl">Mes rappels</h2>
      <ul className="mt-2 divide-y divide-trait">
        {items.map(({ key, label, note, busy, cancel }) => (
          <li key={key} className="flex items-center justify-between gap-3 py-2">
            <span className="min-w-0 break-words">{label}{note && <span className="block text-sm text-vide">{note}</span>}</span>
            <button type="button" className={`${secondary} shrink-0`} disabled={busy} onClick={cancel}>Annuler<span className="sr-only"> le rappel : {label}</span></button>
          </li>
        ))}
      </ul>
      {errors.map((e) => <p key={e} role="alert" className="mt-2 text-sm text-vide">{e}</p>)}
    </section>
  );
}
