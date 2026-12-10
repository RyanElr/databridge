import { NextResponse, type NextRequest } from 'next/server';
import { buildCsp, getListenPort, isAllowedHost, localOriginFor, SECURITY_HEADERS } from './server/http/localOrigin';
import {
  announceSignInLink,
  AUTH_PATH,
  consumeBootstrapToken,
  displayOrigin,
  hasValidSession,
  isDesktopSession,
  sessionSetCookie,
  UNAUTHORIZED_PAGE_CSP,
  unauthorizedPage,
} from './server/security/sessionAuth';

/**
 * S'applique à TOUTES les requêtes (pages, API, fichiers statiques), sauf /api/backups/import (voir `config` en bas).
 * 1. Refus (421) de tout `Host` autre que 127.0.0.1 / localhost / [::1] sur le port local :
 *    parade au DNS rebinding (sans ce contrôle sur les pages, un site tiers pourrait lire le jeton).
 * 2. Secret de session de lancement (cookie `dbx_session_<port>`, cf. `server/security/sessionAuth.ts`) :
 *    sans lui -> 401 (page sobre ou JSON), y compris pour les fichiers statiques. Exceptions :
 *    `/auth` (lien d'amorçage à usage unique) et `/api/health` (statut minimal sans cookie).
 * 3. En-têtes de sécurité, dont une CSP à nonce par requête (appliqué automatiquement par Next).
 */
export function proxy(request: NextRequest): NextResponse {
  const host = request.headers.get('host');
  if (!isAllowedHost(host)) {
    return new NextResponse('Hôte non autorisé', {
      status: 421,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
    });
  }

  const port = getListenPort();
  const pathname = request.nextUrl.pathname;
  const authenticated = hasValidSession(request.headers.get('cookie'), port);

  if (pathname === AUTH_PATH || pathname === `${AUTH_PATH}/`) {
    return handleAuth(request, port, authenticated, `${localOriginFor(host as string)}/`);
  }
  if (!authenticated && !isHealthPath(pathname)) return unauthorized(pathname, port);

  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = buildCsp(nonce, process.env.NODE_ENV === 'development', (host as string).toLowerCase());

  // Next lit la CSP de la requête pour appliquer le nonce à ses propres scripts.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) response.headers.set(k, v);
  // L'API impose déjà `no-store` (withGuard). Le flux SSE garde SON en-tête
  // (`no-cache, no-store, no-transform`) : l'écraser ici réactivait la compression de Next,
  // qui met le flux en tampon et retarde les événements.
  if (pathname.startsWith('/api/') && !isEventStreamPath(pathname)) response.headers.set('Cache-Control', 'no-store');
  return response;
}

function isHealthPath(pathname: string): boolean {
  return pathname === '/api/health' || pathname === '/api/health/';
}

/** `/api/operations/<id>/events` : flux `text/event-stream`. */
function isEventStreamPath(pathname: string): boolean {
  return /^\/api\/operations\/[^/]+\/events\/?$/.test(pathname);
}

function htmlHeaders(): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    'Content-Security-Policy': UNAUTHORIZED_PAGE_CSP,
  };
}

/** 401 : JSON pour l'API, page sobre sinon ; le lien d'amorçage est réaffiché dans le terminal. */
function unauthorized(pathname: string, port: number): NextResponse {
  if (pathname.startsWith('/api/')) {
    return NextResponse.json(
      { ok: false, error: { code: 'UNAUTHENTICATED', message: 'Session absente ou invalide. Ouvrir le lien de connexion affiché dans le terminal.' } },
      { status: 401, headers: { 'Cache-Control': 'no-store', ...SECURITY_HEADERS } },
    );
  }
  const desktop = isDesktopSession();
  if (!desktop && !pathname.startsWith('/_next/')) announceSignInLink(displayOrigin(port));
  return new NextResponse(unauthorizedPage({ desktop }), { status: 401, headers: htmlHeaders() });
}

/**
 * `GET /auth?k=<jeton à usage unique>` : pose le cookie de session puis redirige (303) vers `/`.
 * La redirection retire `k` de la barre d'adresse ; le jeton consommé ne fonctionne plus.
 * Jamais journalisé.
 */
function handleAuth(request: NextRequest, port: number, authenticated: boolean, home: string): NextResponse {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return new NextResponse('Méthode non autorisée', {
      status: 405,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Allow: 'GET', ...SECURITY_HEADERS },
    });
  }
  const k = request.nextUrl.searchParams.get('k');
  if (consumeBootstrapToken(k)) {
    return new NextResponse(null, {
      status: 303,
      // URL absolue exigée par Next dans le proxy ; origine issue du Host déjà validé.
      headers: { Location: home, 'Set-Cookie': sessionSetCookie(port), 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
    });
  }
  // Déjà connecté (ex. lien rouvert depuis l'historique) : retour à l'accueil, sans rien changer.
  if (authenticated) {
    return new NextResponse(null, { status: 303, headers: { Location: home, 'Cache-Control': 'no-store', ...SECURITY_HEADERS } });
  }
  const desktop = isDesktopSession();
  if (!desktop) announceSignInLink(displayOrigin(port));
  return new NextResponse(unauthorizedPage({ desktop, invalidLink: k !== null }), { status: 401, headers: htmlHeaders() });
}

/**
 * Seule exclusion : l'import d'archive. Quand le proxy s'applique, Next met le corps en
 * tampon et le tronque au-delà de 10 Mo, ce qui casserait l'import de grosses archives.
 * Cette route reste protégée : `withGuard` y refait le contrôle du `Host`, du cookie de
 * session, de l'`Origin` et du jeton, et elle ne renvoie que du JSON.
 */
export const config = {
  matcher: ['/((?!api/backups/import$).*)'],
};
