import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** En-tête transportant le jeton de session. */
export const CSRF_HEADER = 'x-dbx-token';
/** Nom de la balise <meta> injectée par le layout. */
export const CSRF_META_NAME = 'dbx-csrf';

/** Jeton de session : 32 octets aléatoires, base64url (43 caractères). */
export function generateCsrfToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Compare un jeton reçu au jeton attendu en temps constant.
 * Les deux valeurs sont d'abord hachées (SHA-256) pour obtenir des tampons de même
 * longueur : la longueur du jeton reçu ne fuit pas par le temps de réponse.
 */
export function tokensMatch(received: string | null | undefined, expected: string): boolean {
  if (typeof received !== 'string' || received.length === 0 || received.length > 512) return false;
  if (expected.length === 0) return false;
  const a = createHash('sha256').update(received, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}
