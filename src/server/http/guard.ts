import { z } from 'zod';
import '../validation/zodLocale';
import { getRuntime } from '../runtime';
import { CSRF_HEADER, tokensMatch } from '../security/csrfToken';
import { getSessionSecret, hasValidSession } from '../security/sessionAuth';
import { idempotencyKeySchema } from '../validation/names';
import { ApiError, ErrorCodes, toErrorResponse, zodIssues } from './apiErrors';
import { getListenPort, isAllowedHost, localOriginFor } from './localOrigin';
import { API_HEADERS } from './respond';

/**
 * Protection commune de chaque handler d'API (cf. ARCHITECTURE E.2) :
 * 1. `Host` ∈ {127.0.0.1, localhost, [::1]}:<port>            -> 421
 * 1 bis. cookie de session de lancement (`dbx_session_<port>`, temps constant) -> 401
 *    (sauf `allowAnonymous` : le handler reçoit alors `authenticated: false`)
 * 2. `Origin`, s'il est présent, identique à l'origine locale  -> 403
 * 3. `Sec-Fetch-Site`, s'il est présent, ∈ {same-origin, none} -> 403
 * 4. hors GET/HEAD : `Content-Type: application/json` (ou multipart si autorisé) -> 415
 *    et en-tête `X-DBX-Token` égal au jeton de session (temps constant)          -> 403
 * 5. `Idempotency-Key` si exigée                                -> 428
 * 6. validation Zod des paramètres, de la query et du corps     -> 400 / 422
 * Aucun en-tête CORS n'est jamais émis ; `Cache-Control: no-store` sur toutes les réponses.
 */

const SAFE_METHODS = new Set(['GET', 'HEAD']);
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none']);
export const DEFAULT_MAX_JSON_BYTES = 1024 * 1024;

type AnySchema = z.ZodType;
type Out<S> = S extends z.ZodType ? z.output<S> : undefined;

export interface GuardOptions<
  B extends AnySchema | undefined = undefined,
  Q extends AnySchema | undefined = undefined,
  P extends AnySchema | undefined = undefined,
> {
  /** Schéma du corps JSON. Sans schéma, le corps est ignoré (mais l'en-tête reste exigé hors GET). */
  body?: B;
  /** Schéma de la query (`URLSearchParams` converti en objet, dernière valeur gagnante). */
  query?: Q;
  /** Schéma des paramètres de route dynamiques. */
  params?: P;
  /** Exige aussi le jeton sur GET (par défaut : uniquement hors GET). */
  requireTokenOnGet?: boolean;
  /**
   * Accepte une requête sans cookie de session (uniquement `/api/health`, statut minimal).
   * Le handler reçoit `authenticated` et ne doit alors rien renvoyer de sensible.
   */
  allowAnonymous?: boolean;
  /** Exige `Idempotency-Key` (requêtes qui lancent une opération). */
  requireIdempotencyKey?: boolean;
  /** Accepte `multipart/form-data` (import en flux) ; le corps n'est alors pas lu. */
  allowMultipart?: boolean;
  maxBodyBytes?: number;
}

export interface GuardContext<B, Q, P> {
  req: Request;
  body: B;
  query: Q;
  params: P;
  idempotencyKey: string | null;
  /** Origine locale de la requête, ex. `http://127.0.0.1:4477`. */
  origin: string;
  /** Vrai si la requête porte le cookie de session (toujours vrai sans `allowAnonymous`). */
  authenticated: boolean;
}

export type RouteContext = { params: Promise<Record<string, string | string[] | undefined>> };
export type GuardedHandler = (req: Request, ctx?: RouteContext) => Promise<Response>;

/** Dépendances injectables (tests). */
export interface GuardDeps {
  getToken: () => string;
  /** Secret de session de lancement (cookie). Par défaut : celui du processus. */
  getSessionSecret?: () => string;
  port?: number;
}

const defaultDeps: GuardDeps = { getToken: () => getRuntime().csrfToken, getSessionSecret };

function reject(status: number, code: string, message: string): never {
  throw new ApiError(status, code, message);
}

async function readBodyLimited(req: Request, max: number): Promise<string> {
  const declared = req.headers.get('content-length');
  if (declared !== null && Number(declared) > max) {
    reject(413, ErrorCodes.PAYLOAD_TOO_LARGE, 'Corps de requête trop volumineux.');
  }
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      reject(413, ErrorCodes.PAYLOAD_TOO_LARGE, 'Corps de requête trop volumineux.');
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks));
}

function parseWith<S extends AnySchema>(schema: S, value: unknown, status: number, what: string): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new ApiError(status, ErrorCodes.VALIDATION_ERROR, `${what} invalide(s).`, zodIssues(r.error));
  }
  return r.data;
}

function mediaType(req: Request): string {
  return (req.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

/** Contrôles d'en-têtes (sans lecture du corps). Lève une `ApiError` en cas de refus. */
export function checkRequestHeaders(
  req: Request,
  opts: Pick<GuardOptions, 'requireTokenOnGet' | 'requireIdempotencyKey' | 'allowMultipart' | 'allowAnonymous'>,
  deps: GuardDeps = defaultDeps,
): { origin: string; idempotencyKey: string | null; authenticated: boolean } {
  const host = req.headers.get('host');
  if (!isAllowedHost(host, deps.port)) {
    reject(421, ErrorCodes.FORBIDDEN_HOST, 'Hôte non autorisé.');
  }
  const origin = localOriginFor(host as string);

  const secret = (deps.getSessionSecret ?? getSessionSecret)();
  const authenticated = hasValidSession(req.headers.get('cookie'), deps.port ?? getListenPort(), secret);
  if (!authenticated && opts.allowAnonymous !== true) {
    reject(401, ErrorCodes.UNAUTHENTICATED, 'Session absente ou invalide. Ouvrir le lien de connexion affiché dans le terminal.');
  }

  const reqOrigin = req.headers.get('origin');
  if (reqOrigin !== null && reqOrigin.toLowerCase() !== origin) {
    reject(403, ErrorCodes.FORBIDDEN_ORIGIN, 'Origine non autorisée.');
  }

  const site = req.headers.get('sec-fetch-site');
  if (site !== null && !ALLOWED_FETCH_SITES.has(site.toLowerCase())) {
    reject(403, ErrorCodes.FORBIDDEN_FETCH_SITE, 'Requête intersite refusée.');
  }

  const method = req.method.toUpperCase();
  const safe = SAFE_METHODS.has(method);
  if (!safe) {
    const type = mediaType(req);
    const okType = type === 'application/json' || (opts.allowMultipart === true && type === 'multipart/form-data');
    if (!okType) {
      reject(
        415,
        ErrorCodes.UNSUPPORTED_MEDIA_TYPE,
        opts.allowMultipart ? 'Content-Type attendu : application/json ou multipart/form-data.' : 'Content-Type attendu : application/json.',
      );
    }
  }
  if (!safe || opts.requireTokenOnGet === true) {
    if (!tokensMatch(req.headers.get(CSRF_HEADER), deps.getToken())) {
      reject(403, ErrorCodes.INVALID_TOKEN, 'Jeton de session absent ou invalide.');
    }
  }

  let idempotencyKey: string | null = null;
  const rawKey = req.headers.get('idempotency-key');
  if (rawKey !== null) {
    const parsed = idempotencyKeySchema.safeParse(rawKey);
    if (!parsed.success) reject(400, ErrorCodes.BAD_REQUEST, 'En-tête Idempotency-Key invalide.');
    idempotencyKey = parsed.data;
  } else if (opts.requireIdempotencyKey) {
    reject(428, ErrorCodes.IDEMPOTENCY_KEY_REQUIRED, 'L’en-tête Idempotency-Key est obligatoire.');
  }
  return { origin, idempotencyKey, authenticated };
}

function finalize(res: Response): Response {
  // Jamais de CORS, jamais de cache.
  const headers = new Headers(res.headers);
  for (const key of [...headers.keys()]) {
    if (key.toLowerCase().startsWith('access-control-')) headers.delete(key);
  }
  for (const [k, v] of Object.entries(API_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * Enveloppe un handler de route App Router avec la protection commune.
 * Usage : `export const POST = withGuard({ body: schema, requireIdempotencyKey: true }, async ({ body }) => ok(...))`
 */
export function withGuard<
  B extends AnySchema | undefined = undefined,
  Q extends AnySchema | undefined = undefined,
  P extends AnySchema | undefined = undefined,
>(
  opts: GuardOptions<B, Q, P>,
  handler: (ctx: GuardContext<Out<B>, Out<Q>, Out<P>>) => Promise<Response> | Response,
  deps: GuardDeps = defaultDeps,
): GuardedHandler {
  return async (req: Request, routeCtx?: RouteContext): Promise<Response> => {
    try {
      const { origin, idempotencyKey, authenticated } = checkRequestHeaders(req, opts, deps);

      const rawParams = routeCtx ? await routeCtx.params : {};
      const params = (opts.params ? parseWith(opts.params, rawParams, 400, 'Paramètre(s)') : undefined) as Out<P>;

      let query = undefined as Out<Q>;
      if (opts.query) {
        const url = new URL(req.url);
        query = parseWith(opts.query, Object.fromEntries(url.searchParams.entries()), 400, 'Paramètre(s)') as Out<Q>;
      }

      let body = undefined as Out<B>;
      const isMultipart = mediaType(req) === 'multipart/form-data';
      if (opts.body && !SAFE_METHODS.has(req.method.toUpperCase()) && !isMultipart) {
        const text = await readBodyLimited(req, opts.maxBodyBytes ?? DEFAULT_MAX_JSON_BYTES);
        let json: unknown;
        try {
          json = text.length === 0 ? undefined : JSON.parse(text);
        } catch {
          throw new ApiError(400, ErrorCodes.INVALID_JSON, 'Corps JSON invalide.');
        }
        body = parseWith(opts.body, json, 422, 'Donnée(s)') as Out<B>;
      }

      const res = await handler({ req, body, query, params, idempotencyKey, origin, authenticated });
      return finalize(res);
    } catch (err) {
      return finalize(toErrorResponse(err));
    }
  };
}
