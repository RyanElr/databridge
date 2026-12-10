/** Formatage d'affichage (interface en français). Une valeur inconnue s'affiche « — », jamais une estimation. */

const LOCALE = 'fr-FR';
export const UNKNOWN = '—';
/** Espace insécable entre un nombre et son unité (« 12 Mo », « 20 s »). */
const NBSP = ' ';

export function formatNumber(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return UNKNOWN;
  return new Intl.NumberFormat(LOCALE).format(n);
}

/** Unités binaires en octets (1 ko = 1024 o), notation française. */
const UNITS = ['o', 'ko', 'Mo', 'Go', 'To', 'Po'];

/** Octets en unités binaires (1 ko = 1024 o). */
export function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return UNKNOWN;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const formatted = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: unit === 0 ? 0 : digits }).format(value);
  return `${formatted}${NBSP}${UNITS[unit]}`;
}

/** Durée lisible : « 850 ms », « 42 s », « 3 min 05 s », « 2 h 07 min ». */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return UNKNOWN;
  if (ms < 1000) return `${Math.round(ms)}${NBSP}ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}${NBSP}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return `${totalMin}${NBSP}min ${String(sec).padStart(2, '0')}${NBSP}s`;
  const h = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return `${h}${NBSP}h ${String(min).padStart(2, '0')}${NBSP}min`;
}

/** Temps restant : `null` signifie « non calculable » (pas d'estimation inventée). */
export function formatEta(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return 'calcul en cours…';
  if (ms < 1000) return `moins d’1${NBSP}s`;
  return `environ ${formatDuration(ms)}`;
}

/** Fraction 0..1 en pourcentage ; `null` -> « — » (barre indéterminée côté UI). */
export function formatPercent(fraction: number | null | undefined, digits = 0): string {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return UNKNOWN;
  return new Intl.NumberFormat(LOCALE, { style: 'percent', maximumFractionDigits: digits }).format(
    Math.min(1, Math.max(0, fraction)),
  );
}

export function formatDateTime(iso: string | number | null | undefined): string {
  if (iso === null || iso === undefined) return UNKNOWN;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return UNKNOWN;
  return new Intl.DateTimeFormat(LOCALE, { dateStyle: 'medium', timeStyle: 'short' }).format(d);
}

/** Date relative courte (« il y a 3 minutes »), repli sur la date absolue au-delà de 7 jours. */
export function formatRelative(iso: string | number | null | undefined, now: number = Date.now()): string {
  if (iso === null || iso === undefined) return UNKNOWN;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return UNKNOWN;
  const diff = Math.round((t - now) / 1000);
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat(LOCALE, { numeric: 'auto' });
  if (abs < 45) return 'à l’instant';
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute');
  if (abs < 86_400) return rtf.format(Math.round(diff / 3600), 'hour');
  if (abs < 7 * 86_400) return rtf.format(Math.round(diff / 86_400), 'day');
  return formatDateTime(t);
}

/** Pluriel français : 0 et 1 au singulier, au-delà au pluriel. */
export function plural(n: number, singular: string, pluralForm: string = `${singular}s`): string {
  return Math.abs(n) < 2 ? singular : pluralForm;
}

/** Nombre formaté suivi du nom accordé : « 0 collection », « 1 234 documents ». */
export function countLabel(n: number, singular: string, pluralForm?: string): string {
  return `${formatNumber(n)} ${plural(n, singular, pluralForm)}`;
}
