const VOTER_KEY = "optymo-bike-voter";
let voter: string | undefined;
/** Identifiant de cet appareil, tiré au premier envoi. undefined hors HTTPS, où le navigateur n'en donne pas. */
export function voterId() {
  try {
    voter ??= localStorage.getItem(VOTER_KEY) ?? undefined;
    if (!voter && (voter = crypto.randomUUID?.())) localStorage.setItem(VOTER_KEY, voter);
  } catch {
    // Stockage refusé : l'identifiant ne vaut que le temps de la visite.
  }
  return voter;
}
