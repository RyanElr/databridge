import { z } from 'zod';
import './zodLocale';

/**
 * Règles de nommage MongoDB (cf. ARCHITECTURE F).
 * - base : non vide, < 64 octets UTF-8, sans caractère nul ;
 *   interdits partout : `/ \ . " $` et l'espace ; en destination s'ajoute `*`
 *   (et les caractères interdits sous Windows : `< > : | ?`).
 * - bases système `admin`, `local`, `config` refusées (ni source ni destination).
 * - collection : non vide, sans `$` ni caractère nul, ne commence ni par `system.` ni par `.`,
 *   espace de noms `base.collection` ≤ 255 octets.
 */

export const MAX_DB_NAME_BYTES = 63; // « moins de 64 octets »
export const MAX_NAMESPACE_BYTES = 255;
export const RESERVED_DB_NAMES = ['admin', 'local', 'config'] as const;

const SOURCE_FORBIDDEN = ['/', '\\', '.', ' ', '"', '$', '\0'];
const DEST_FORBIDDEN = [...SOURCE_FORBIDDEN, '*', '<', '>', ':', '|', '?'];

export type DbNameRole = 'source' | 'destination';

export interface NameCheck {
  ok: boolean;
  reason?: string;
}

const encoder = new TextEncoder();
export function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

function describeChar(c: string): string {
  if (c === '\0') return 'caractère nul';
  if (c === ' ') return 'espace';
  return `"${c}"`;
}

export function checkDbName(name: string, role: DbNameRole): NameCheck {
  if (typeof name !== 'string' || name.length === 0) return { ok: false, reason: 'Nom de base vide.' };
  if (utf8Length(name) > MAX_DB_NAME_BYTES) {
    return { ok: false, reason: `Nom de base trop long (${MAX_DB_NAME_BYTES} octets au maximum).` };
  }
  const forbidden = role === 'destination' ? DEST_FORBIDDEN : SOURCE_FORBIDDEN;
  const bad = forbidden.find((c) => name.includes(c));
  if (bad !== undefined) {
    return { ok: false, reason: `Caractère interdit dans le nom de base « ${name} » : ${describeChar(bad)}.` };
  }
   
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false, reason: 'Caractères de contrôle interdits dans le nom de base.' };
  }
  if ((RESERVED_DB_NAMES as readonly string[]).includes(name.toLowerCase())) {
    return { ok: false, reason: `La base système « ${name} » ne peut pas être utilisée.` };
  }
  return { ok: true };
}

export function checkCollectionName(name: string, db?: string): NameCheck {
  if (typeof name !== 'string' || name.length === 0) return { ok: false, reason: 'Nom de collection vide.' };
  if (name.includes('\0')) return { ok: false, reason: 'Caractère nul interdit dans le nom de collection.' };
   
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false, reason: 'Caractères de contrôle interdits dans le nom de collection.' };
  }
  if (name.includes('$')) return { ok: false, reason: `Caractère « $ » interdit dans le nom de collection « ${name} ».` };
  if (name.startsWith('system.')) return { ok: false, reason: `Collection système « ${name} » non prise en charge.` };
  if (name.startsWith('.') || name.endsWith('.')) {
    return { ok: false, reason: `Le nom de collection « ${name} » ne peut ni commencer ni finir par un point.` };
  }
  const nsBytes = utf8Length(name) + (db === undefined ? 0 : utf8Length(db) + 1);
  if (nsBytes > MAX_NAMESPACE_BYTES) {
    return { ok: false, reason: `Espace de noms trop long pour « ${name} » (${MAX_NAMESPACE_BYTES} octets au maximum).` };
  }
  return { ok: true };
}

function refineWith(check: (v: string) => NameCheck) {
  return (value: string, ctx: z.RefinementCtx) => {
    const r = check(value);
    if (!r.ok) ctx.addIssue({ code: 'custom', message: r.reason ?? 'Nom invalide.' });
  };
}

export const sourceDbNameSchema = z.string().superRefine(refineWith((v) => checkDbName(v, 'source')));
export const destinationDbNameSchema = z
  .string()
  .superRefine(refineWith((v) => checkDbName(v, 'destination')));
export const collectionNameSchema = z.string().superRefine(refineWith((v) => checkCollectionName(v)));

/** Liste de collections : non vide, sans doublon. */
export const collectionListSchema = z
  .array(collectionNameSchema)
  .min(1, 'Sélectionner au moins une collection.')
  .max(10_000)
  .superRefine((list, ctx) => {
    if (new Set(list).size !== list.length) {
      ctx.addIssue({ code: 'custom', message: 'Collection en double dans la sélection.' });
    }
  });

/** `'all'` ou liste explicite. */
export const collectionSelectionSchema = z.union([z.literal('all'), collectionListSchema]);

/** Identifiant interne (UUID ou identifiant compact). */
export const idSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,64}$/, 'Identifiant invalide.');

/** En-tête Idempotency-Key. */
export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,128}$/, 'En-tête Idempotency-Key invalide (8 à 128 caractères [A-Za-z0-9_-]).');
