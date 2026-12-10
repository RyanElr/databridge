/**
 * Client HTTP du navigateur : ajoute le jeton de session (`X-DBX-Token`, lu dans
 * `<meta name="dbx-csrf">`), `Content-Type: application/json` hors GET, et
 * `Idempotency-Key` pour les requêtes qui lancent une opération.
 */

export const CSRF_META_NAME = 'dbx-csrf';
export const CSRF_HEADER = 'X-DBX-Token';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getCsrfToken(): string {
  if (typeof document === 'undefined') return '';
  const meta = document.querySelector<HTMLMetaElement>(`meta[name="${CSRF_META_NAME}"]`);
  return meta?.content ?? '';
}

/** Nouvelle clé d'idempotence (à générer UNE fois par intention utilisateur, puis réutiliser). */
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Clé à réutiliser pour toute nouvelle tentative de la même action. */
  idempotencyKey?: string;
  headers?: Record<string, string>;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** En-têtes communs (utilisés aussi par le flux SSE). */
export function baseHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers(extra);
  headers.set('Accept', 'application/json');
  const token = getCsrfToken();
  if (token) headers.set(CSRF_HEADER, token);
  return headers;
}

export async function apiFetch<T>(method: Method, path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
  if (!path.startsWith('/api/')) throw new Error('Chemin d’API invalide.');
  const headers = baseHeaders(opts.headers);
  if (method !== 'GET') headers.set('Content-Type', 'application/json');
  if (opts.idempotencyKey) headers.set('Idempotency-Key', opts.idempotencyKey);

  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      signal: opts.signal,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiClientError(0, 'NETWORK_ERROR', 'Le service local est injoignable.');
  }

  if (res.status === 204) return undefined as T;
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new ApiClientError(res.status, 'INVALID_RESPONSE', `Réponse illisible (HTTP ${res.status}).`);
  }
  const p = payload as { ok?: boolean; data?: T; error?: { code?: string; message?: string; details?: unknown } };
  if (res.ok && p.ok === true) return p.data as T;
  throw new ApiClientError(
    res.status,
    p.error?.code ?? 'HTTP_ERROR',
    p.error?.message ?? `Erreur HTTP ${res.status}.`,
    p.error?.details,
  );
}

export const api = {
  get: <T>(path: string, opts?: RequestOptions) => apiFetch<T>('GET', path, undefined, opts),
  post: <T>(path: string, body?: unknown, opts?: RequestOptions) => apiFetch<T>('POST', path, body, opts),
  put: <T>(path: string, body?: unknown, opts?: RequestOptions) => apiFetch<T>('PUT', path, body, opts),
  patch: <T>(path: string, body?: unknown, opts?: RequestOptions) => apiFetch<T>('PATCH', path, body, opts),
  del: <T>(path: string, body?: unknown, opts?: RequestOptions) => apiFetch<T>('DELETE', path, body, opts),
};

/** Problème de validation renvoyé par l'API (`details` d'une erreur 400 / 422). */
export interface FieldIssue {
  path: string;
  message: string;
}

/** Extrait les problèmes de champ d'une erreur d'API (format `zodIssues`). */
export function fieldIssues(err: unknown): FieldIssue[] {
  if (!(err instanceof ApiClientError) || !Array.isArray(err.details)) return [];
  return err.details.filter(
    (d): d is FieldIssue =>
      typeof d === 'object' && d !== null && typeof (d as FieldIssue).path === 'string' && typeof (d as FieldIssue).message === 'string',
  );
}

/** Message lisible pour n'importe quelle erreur (jamais de pile). */
export function errorMessage(err: unknown, fallback = 'Une erreur est survenue.'): string {
  if (err instanceof ApiClientError) return err.message;
  if (err instanceof DOMException && err.name === 'AbortError') return 'Requête annulée.';
  return fallback;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}
