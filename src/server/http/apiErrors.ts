import { ZodError } from 'zod';
import { redact, redactError } from '../security/redact';
import { fail } from './respond';

/**
 * Gestion centralisée des erreurs d'API. Une réponse d'erreur ne contient jamais
 * de pile, de chemin interne ni de secret : seuls un code stable et un message en anglais.
 */

export const ErrorCodes = {
  BAD_REQUEST: 'BAD_REQUEST',
  INVALID_JSON: 'INVALID_JSON',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  FORBIDDEN_HOST: 'FORBIDDEN_HOST',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN_ORIGIN: 'FORBIDDEN_ORIGIN',
  FORBIDDEN_FETCH_SITE: 'FORBIDDEN_FETCH_SITE',
  INVALID_TOKEN: 'INVALID_TOKEN',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  CONFLICT: 'CONFLICT',
  RESOURCE_LOCKED: 'RESOURCE_LOCKED',
  CAPACITY_EXCEEDED: 'CAPACITY_EXCEEDED',
  SECRET_IN_URI: 'SECRET_IN_URI',
  CONNECTION_NAME_TAKEN: 'CONNECTION_NAME_TAKEN',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes] | (string & {});

/**
 * Marque d'identité des `ApiError`, partagée entre empaquetages. Next compile
 * `instrumentation.ts` et les routes dans des empaquetages distincts : chacun a SA copie de
 * la classe. Le runtime (registre, dépôts SQLite…) étant créé par l'instrumentation, une
 * `ApiError` levée par lui n'était pas reconnue par `instanceof` côté route (réponse 500 au
 * lieu de 409, ex. nom de connexion déjà pris). `Symbol.for` est global au processus.
 */
const API_ERROR_BRAND = Symbol.for('databridge.ApiError');

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: unknown;

  /**
   * `x instanceof ApiError` reconnaît aussi les `ApiError` créées par une autre copie du module.
   * Les sous-classes gardent le contrôle habituel par chaîne de prototypes.
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    if (this !== ApiError) return Function.prototype[Symbol.hasInstance].call(this, value);
    return isApiErrorLike(value);
  }

  constructor(status: number, code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    Object.defineProperty(this, API_ERROR_BRAND, { value: true, enumerable: false });
  }
}

/** Vrai pour toute `ApiError`, quelle que soit la copie du module qui l'a créée. */
export function isApiErrorLike(value: unknown): value is ApiError {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[API_ERROR_BRAND] === true &&
    typeof (value as { status?: unknown }).status === 'number' &&
    typeof (value as { code?: unknown }).code === 'string'
  );
}

/** `ZodError`, y compris d'une autre copie de zod (même raison que pour `ApiError`). */
function isZodErrorLike(value: unknown): value is ZodError {
  return (
    value instanceof ZodError ||
    (value instanceof Error && value.name === 'ZodError' && Array.isArray((value as { issues?: unknown }).issues))
  );
}

export const badRequest = (message: string, details?: unknown) =>
  new ApiError(400, ErrorCodes.BAD_REQUEST, message, details);
export const notFound = (message = 'Ressource introuvable.') => new ApiError(404, ErrorCodes.NOT_FOUND, message);
export const conflict = (message: string, details?: unknown) =>
  new ApiError(409, ErrorCodes.CONFLICT, message, details);

/** Résumé sûr des problèmes de validation : chemin + message, jamais la valeur reçue. */
export function zodIssues(err: ZodError): { path: string; message: string }[] {
  return err.issues.slice(0, 50).map((i) => ({
    path: i.path.map(String).join('.'),
    message: redact(i.message),
  }));
}

/** Convertit n'importe quelle erreur en réponse HTTP sûre. */
export function toErrorResponse(err: unknown): Response {
  if (err instanceof ApiError) {
    return fail(err.status, {
      code: err.code,
      message: redact(err.message),
      ...(err.details !== undefined ? { details: sanitizeDetails(err.details) } : {}),
    });
  }
  if (isZodErrorLike(err)) {
    return fail(422, {
      code: ErrorCodes.VALIDATION_ERROR,
      message: 'Données invalides.',
      details: zodIssues(err),
    });
  }
  // Erreur inattendue : journalisée côté serveur (masquée), message générique côté client.
  console.error('[api] erreur inattendue :', redactError(err));
  return fail(500, { code: ErrorCodes.INTERNAL, message: 'Erreur interne du serveur.' });
}

/** Les détails passent par JSON puis `redact()` ; tout ce qui n'est pas sérialisable est retiré. */
function sanitizeDetails(details: unknown): unknown {
  try {
    const json = JSON.stringify(details);
    if (json === undefined) return undefined;
    const cleaned = redact(json);
    return JSON.parse(cleaned);
  } catch {
    return undefined;
  }
}
