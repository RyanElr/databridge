import type { CheckResult } from '../types';
import { plural } from '../text/fr';

/**
 * Message d'erreur lisible construit à partir du DÉTAIL des contrôles en échec (jamais de leur
 * libellé : un libellé affirmatif comme « Archive unchanged during restore » se lirait à
 * l'envers après « failed: »). Chaque détail est une phrase autonome terminée par un point ;
 * au-delà de `max`, le nombre de contrôles restants est indiqué.
 */
export function failedChecksMessage(
  failing: readonly CheckResult[],
  opts: { prefix: string; suffix?: string; fallback: string; max?: number },
): string {
  if (failing.length === 0) return opts.fallback;
  const max = opts.max ?? 5;
  const parts = failing.slice(0, max).map((c) => {
    const detail = c.detail.trim() || c.label.trim();
    return /[.!?]$/.test(detail) ? detail : `${detail}.`;
  });
  const more = failing.length > max ? ` (${plural(failing.length - max, 'autre contrôle échoué', 'autres contrôles échoués')} dans le rapport.)` : '';
  const suffix = opts.suffix ? ` ${opts.suffix}` : '';
  return `${opts.prefix} ${parts.join(' ')}${more}${suffix}`;
}
