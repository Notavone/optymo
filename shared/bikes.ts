// Vélos : calculs du site, sans rien de Deno.

type Reading = { at: string; available: number };

const GAP_MS = 10 * 60_000; // au-delà, un trou de collecte : on ne sait pas ce qu'il s'y est passé

/** Le moins et le plus de vélos relevés, et le temps passé sans aucun vélo (ms, hors trous de collecte). null sans relevé. */
export function daySummary(history: Reading[]) {
  if (!history.length) return null;
  let emptyMs = 0;
  for (let i = 1; i < history.length; i++) {
    const ms = Date.parse(history[i].at) - Date.parse(history[i - 1].at);
    if (history[i - 1].available === 0 && ms <= GAP_MS) emptyMs += ms;
  }
  const counts = history.map((r) => r.available);
  return { min: Math.min(...counts), max: Math.max(...counts), emptyMs };
}

/** « 40 min », « 1 h 10 », « 6 jours ». */
export function lasting(ms: number) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) {
    const rest = min % 60;
    return `${Math.floor(min / 60)} h${
      rest ? ` ${String(rest).padStart(2, "0")}` : ""
    }`;
  }
  return `${Math.floor(min / 1440)} jours`;
}
