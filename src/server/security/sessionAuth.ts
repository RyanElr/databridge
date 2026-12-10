import { randomBytes } from 'node:crypto';
import { tokensMatch } from './csrfToken';

/**
 * Secret de session de lancement (cf. ARCHITECTURE E.2) : exigé sur TOUTES les requêtes
 * (pages, API, import, fichiers statiques), porté par un cookie `HttpOnly; SameSite=Strict`.
 *
 * Sans lui, n'importe quel programme ou compte de la machine pouvait lire le jeton anti-CSRF
 * dans la page (`GET /` avec le bon Host) puis piloter toute l'API.
 *
 * - Application de bureau : le processus principal Electron génère le secret, le transmet au
 *   serveur (`DATABRIDGE_SESSION_SECRET`, avec `DATABRIDGE_DESKTOP=1`) et pose le cookie dans
 *   sa session avant d'ouvrir la fenêtre. Pas de lien d'amorçage.
 * - Mode navigateur (`npm start`, `npm run dev`) : le serveur génère le secret au démarrage
 *   et affiche dans le terminal un lien d'amorçage À USAGE UNIQUE
 *   (`http://127.0.0.1:4477/auth?k=…`) qui pose le cookie puis redirige vers `/`.
 *   Un lien consommé est remplacé par un nouveau, réaffiché dans le terminal quand une page
 *   est demandée sans cookie (au plus une fois toutes les 10 s), et au redémarrage.
 *
 * L'état vit sur `globalThis` (`Symbol.for`) : partagé entre le proxy, l'instrumentation et
 * les routes, que Next compile dans des empaquetages distincts. Module sans autre dépendance
 * que `node:crypto` : utilisable dans le proxy.
 */

export const SESSION_SECRET_ENV = 'DATABRIDGE_SESSION_SECRET';
export const DESKTOP_ENV = 'DATABRIDGE_DESKTOP';
/** Chemin de la page d'amorçage. */
export const AUTH_PATH = '/auth';
/** Délai minimal entre deux affichages du lien dans le terminal. */
export const ANNOUNCE_INTERVAL_MS = 10_000;

const SECRET_RE = /^[A-Za-z0-9_-]{43,128}$/;
const STATE_KEY = Symbol.for('databridge.session');

interface SessionState {
  readonly secret: string;
  /** Lien d'amorçage en attente (`null` : amorçage désactivé, application de bureau). */
  bootstrap: string | null;
  readonly desktop: boolean;
  lastAnnounce: number;
}

type Env = Record<string, string | undefined>;

function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

function createState(env: Env): SessionState {
  const provided = env[SESSION_SECRET_ENV];
  const desktop = env[DESKTOP_ENV] === '1';
  const secret = typeof provided === 'string' && SECRET_RE.test(provided) ? provided : newSecret();
  return { secret, bootstrap: desktop ? null : newSecret(), desktop, lastAnnounce: 0 };
}

function state(env: Env = process.env): SessionState {
  const g = globalThis as unknown as Record<symbol, SessionState | undefined>;
  return (g[STATE_KEY] ??= createState(env));
}

/** Secret de session courant (jamais renvoyé dans une réponse, hors `Set-Cookie`). */
export function getSessionSecret(): string {
  return state().secret;
}

/** Vrai pour l'application de bureau (cookie posé par Electron, pas de lien d'amorçage). */
export function isDesktopSession(): boolean {
  return state().desktop;
}

/**
 * Nom du cookie, propre au port : les cookies ne sont pas isolés par port, deux instances
 * locales (ex. 4477 et un port de test) ne doivent pas écraser leurs sessions respectives.
 */
export function sessionCookieName(port: number): string {
  return `dbx_session_${port}`;
}

/** Valeur d'un cookie dans un en-tête `Cookie` (première occurrence), `null` si absent. */
export function readCookie(header: string | null | undefined, name: string): string | null {
  if (typeof header !== 'string' || header.length === 0 || header.length > 16_384) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    return part.slice(eq + 1).trim();
  }
  return null;
}

/** Vrai si l'en-tête `Cookie` porte le secret de session attendu (temps constant). */
export function hasValidSession(cookieHeader: string | null | undefined, port: number, secret: string = getSessionSecret()): boolean {
  return tokensMatch(readCookie(cookieHeader, sessionCookieName(port)), secret);
}

/** En-tête `Set-Cookie` de session : sans durée (cookie de session du navigateur). */
export function sessionSetCookie(port: number, secret: string = getSessionSecret()): string {
  return `${sessionCookieName(port)}=${secret}; Path=/; HttpOnly; SameSite=Strict`;
}

/**
 * Consomme le jeton d'amorçage s'il est valide (temps constant) : il est aussitôt remplacé
 * par un nouveau, le lien utilisé ne fonctionne plus. Faux si l'amorçage est désactivé.
 */
export function consumeBootstrapToken(received: string | null | undefined): boolean {
  const s = state();
  if (s.bootstrap === null) return false;
  if (!tokensMatch(received, s.bootstrap)) return false;
  s.bootstrap = newSecret();
  // Le lien de remplacement sera affiché à la prochaine demande sans cookie, sans délai.
  s.lastAnnounce = 0;
  return true;
}

/** Origine affichée dans le lien d'amorçage, d'après HOSTNAME et le port. */
export function displayOrigin(port: number, hostname: string | undefined = process.env.HOSTNAME): string {
  const h = (hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const host = h === 'localhost' ? 'localhost' : h === '::1' ? '[::1]' : '127.0.0.1';
  return `http://${host}:${port}`;
}

/** Lien d'amorçage à usage unique en attente, `null` pour l'application de bureau. */
export function signInUrl(origin: string): string | null {
  const s = state();
  return s.bootstrap === null ? null : `${origin}${AUTH_PATH}?k=${s.bootstrap}`;
}

/**
 * Affiche le lien d'amorçage dans le terminal du serveur (sortie standard, jamais dans
 * l'historique ni dans les journaux d'opérations). Limité à un affichage toutes les 10 s,
 * sauf `force`. Renvoie vrai si le lien a été affiché.
 */
export function announceSignInLink(
  origin: string,
  opts: { force?: boolean; now?: number; write?: (line: string) => void } = {},
): boolean {
  const s = state();
  const url = signInUrl(origin);
  if (url === null) return false;
  const now = opts.now ?? Date.now();
  if (!opts.force && now - s.lastAnnounce < ANNOUNCE_INTERVAL_MS) return false;
  s.lastAnnounce = now;
  const write = opts.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  write('');
  write('  DataBridge : ouvrir ce lien de connexion à usage unique dans le navigateur');
  write(`  ${url}`);
  write('  (un nouveau lien s’affiche ici quand une page est demandée sans session)');
  write('');
  return true;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

/** CSP de la page 401 : aucun script, aucune ressource externe. */
export const UNAUTHORIZED_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Page 401 sobre (aucun script, aucune ressource, aucun secret). */
export function unauthorizedPage(opts: { desktop: boolean; invalidLink?: boolean }): string {
  const lead = opts.invalidLink
    ? 'Ce lien de connexion est invalide ou a déjà été utilisé.'
    : 'Cette page exige la session de l’instance DataBridge lancée sur cet ordinateur.';
  const how = opts.desktop
    ? 'Utiliser la fenêtre de l’application de bureau DataBridge. Si elle affiche cette page, choisir <b>Fichier › Relancer</b>.'
    : 'Ouvrir le lien de connexion à usage unique affiché dans le terminal où DataBridge a été lancé ' +
      '(<code>npm start</code> ou <code>npm run dev</code>). Un nouveau lien vient d’y être affiché ; ' +
      'relancer DataBridge en affiche aussi un nouveau.';
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="robots" content="noindex">
<title>${escapeHtml('DataBridge – Connexion requise')}</title>
<style>
  :root { color-scheme: dark light; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 640px; padding: 32px; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  code { font: 13px ui-monospace, Menlo, monospace; }
</style></head><body><main>
<h1>Connexion requise</h1>
<p>${lead}</p>
<p>${how}</p>
</main></body></html>`;
}

/** Réservé aux tests : oublie l'état (nouveau secret au prochain appel). */
export function resetSessionForTests(env?: Env): void {
  const g = globalThis as unknown as Record<symbol, SessionState | undefined>;
  g[STATE_KEY] = env ? createState(env) : undefined;
}
