/**
 * Réponses JSON uniformes de l'API :
 * - succès : `{ ok: true, data }`
 * - échec  : `{ ok: false, error: { code, message, details? } }`
 * Toujours `Cache-Control: no-store`, jamais d'en-tête CORS.
 */

export interface ApiSuccess<T> {
  ok: true;
  data: T;
}

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: unknown;
}

export interface ApiFailure {
  ok: false;
  error: ApiErrorBody;
}

export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

export const API_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
});

function jsonResponse(body: unknown, status: number, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  for (const [k, v] of Object.entries(API_HEADERS)) headers.set(k, v);
  return new Response(JSON.stringify(body), { status, headers });
}

export function ok<T>(data: T, init?: { status?: number; headers?: HeadersInit }): Response {
  return jsonResponse({ ok: true, data } satisfies ApiSuccess<T>, init?.status ?? 200, init?.headers);
}

export function created<T>(data: T, headers?: HeadersInit): Response {
  return ok(data, { status: 201, headers });
}

export function accepted<T>(data: T, headers?: HeadersInit): Response {
  return ok(data, { status: 202, headers });
}

export function noContent(): Response {
  const headers = new Headers();
  for (const [k, v] of Object.entries(API_HEADERS)) headers.set(k, v);
  return new Response(null, { status: 204, headers });
}

export function fail(status: number, error: ApiErrorBody, headers?: HeadersInit): Response {
  return jsonResponse({ ok: false, error } satisfies ApiFailure, status, headers);
}
