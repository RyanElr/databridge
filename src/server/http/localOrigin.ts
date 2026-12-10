/**
 * Règles d'origine locale, partagées par `proxy.ts` (toutes les requêtes) et `withGuard`
 * (chaque handler d'API). Fonctions pures, sans état ni dépendance Node : utilisables
 * dans le proxy sans y importer le runtime.
 */

export const DEFAULT_PORT = 4477;

/**
 * Port d'écoute : PORT (Next y écrit le port réellement utilisé, y compris quand il a dû
 * en choisir un autre), sinon DATABRIDGE_PORT, sinon 4477.
 */
export function getListenPort(env: Record<string, string | undefined> = process.env): number {
  for (const raw of [env.PORT, env.DATABRIDGE_PORT]) {
    if (raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
  }
  return DEFAULT_PORT;
}

/** Valeurs d'en-tête `Host` acceptées (comparaison insensible à la casse). */
export function allowedHosts(port: number = getListenPort()): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
}

/** Vrai si l'en-tête Host désigne exactement l'application locale (parade au DNS rebinding). */
export function isAllowedHost(host: string | null | undefined, port: number = getListenPort()): boolean {
  if (typeof host !== 'string' || host.length === 0 || host.length > 64) return false;
  return allowedHosts(port).includes(host.trim().toLowerCase());
}

/** Origine locale correspondant à un Host autorisé. */
export function localOriginFor(host: string): string {
  return `http://${host.trim().toLowerCase()}`;
}

/**
 * Adresses de bouclage acceptées pour HOSTNAME (cf. ARCHITECTURE E.4). Absent ou vide :
 * REFUSÉ (le serveur Next autonome écouterait alors sur 0.0.0.0, toutes interfaces).
 */
export function isLoopbackHostname(hostname: string | undefined): boolean {
  if (hostname === undefined || hostname.trim() === '') return false;
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/**
 * Valeur de la directive CSP. `nonce` : jeton aléatoire par requête, appliqué
 * automatiquement par Next aux scripts du framework. En développement, React a besoin
 * de `unsafe-eval` et le rechargement à chaud d'une connexion WebSocket locale.
 */
export function buildCsp(nonce: string, isDev: boolean, host: string): string {
  const connect = ["'self'"];
  if (isDev) connect.push(`ws://${host}`);
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    // Attributs style="" générés par React / Radix : nécessaires, sans risque d'exécution de script.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${connect.join(' ')}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
  ];
  return directives.join('; ');
}

/** En-têtes de sécurité communs à toutes les réponses. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
});
