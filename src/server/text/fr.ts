/**
 * Petits utilitaires de rédaction des messages destinés à l'utilisateur (français) :
 * pluriel (0 et 1 au singulier), guillemets français avec espaces insécables, listes de noms
 * tronquées et tailles en octets. Fonctions pures, sans dépendance.
 */

const NBSP = ' ';

/** `3 collections`, `1 collection`, `0 collection` (en français, 0 et 1 sont au singulier). */
export function plural(n: number, one: string, many: string): string {
  return `${n} ${Math.abs(n) < 2 ? one : many}`;
}

/** Forme seule (sans le nombre) accordée selon `n`. */
export function agree(n: number, one: string, many: string): string {
  return Math.abs(n) < 2 ? one : many;
}

/** `« nom »` avec espaces insécables. */
export function q(name: string): string {
  return `«${NBSP}${name}${NBSP}»`;
}

/** `« a », « b » et 3 autres` (au plus `max` noms affichés). */
export function listNames(names: readonly string[], max = 8): string {
  const shown = names.slice(0, max).map(q).join(', ');
  const rest = names.length - max;
  return rest > 0 ? `${shown} et ${plural(rest, 'autre', 'autres')}` : shown;
}

/** Taille lisible en unités françaises : `512 o`, `1,5 Mo`. `inconnue` si invalide. */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return 'inconnue';
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const num = i === 0 ? v.toFixed(0) : v.toFixed(1).replace('.', ',');
  return `${num}${NBSP}${units[i]}`;
}

/** Nom lisible d'un niveau de comparaison ou de vérification. */
export function compareLevelLabel(level: 'quick' | 'hash' | 'deep'): string {
  return level === 'quick' ? 'rapide' : level === 'hash' ? 'empreinte (dbHash)' : 'document par document';
}

/** Nom lisible d'un type de collection MongoDB. */
export function collectionTypeLabel(type: string): string {
  return type === 'view' ? 'vue' : type === 'timeseries' ? 'série temporelle' : type === 'collection' ? 'collection' : type;
}
