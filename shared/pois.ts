// Lieux d'OpenStreetMap (commerces, écoles, services…) : préparés par server/pois.ts, cherchés dans le navigateur.

/** `type` : ce que c'est, en français. `alias` (sigle, autres noms) et `mots` (enseigne, commune) : cherchés, pas affichés. */
export type Poi = {
  id: string;
  nom: string;
  type: string;
  alias: string;
  mots: string;
  lat: number;
  lng: number;
};

export const norm = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const wordsOf = (s: string) => norm(s).match(/[\p{L}\p{N}]+/gu) ?? [];
const LINKS = new Set(
  ["de", "du", "des", "la", "le", "les", "l", "d", "a", "au", "aux", "et"],
);

// Découper 6000 noms à chaque lettre se sentirait sur un téléphone.
const split = new WeakMap<Poi, { name: string[]; all: string[] }>();
function wordsIn(p: Poi) {
  let w = split.get(p);
  if (!w) {
    const name = wordsOf(`${p.nom} ${p.alias}`);
    w = { name, all: [...name, ...wordsOf(`${p.type} ${p.mots}`)] };
    split.set(p, w);
  }
  return w;
}

/**
 * Lieux dont chaque mot cherché commence un mot du nom, du type, d'un autre nom ou de la commune. D'abord ceux que leur
 * nom suffit à trouver ; à égalité, dans l'ordre de `pois`.
 */
export function findPois(q: string, pois: Poi[], max: number): Poi[] {
  const all = wordsOf(q), useful = all.filter((w) => !LINKS.has(w));
  const asked = useful.length ? useful : all;
  if (asked.join("").length < 2) return [];
  const has = (words: string[]) =>
    asked.every((a) => words.some((w) => w.startsWith(a)));
  const byName: Poi[] = [], others: Poi[] = [];
  for (const p of pois) {
    const { name, all } = wordsIn(p);
    if (has(name)) byName.push(p);
    else if (has(all)) others.push(p);
  }
  return [...byName, ...others].slice(0, max);
}
