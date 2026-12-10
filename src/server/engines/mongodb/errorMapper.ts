import { ApiError } from '../../http/apiErrors';
import { redact } from '../../security/redact';

/**
 * Traduction des erreurs du pilote MongoDB en messages compréhensibles, en anglais,
 * sans secret : le message est choisi parmi des textes fixes ; seul un « détail technique »
 * court, passé par `redact()`, reprend le texte d'origine.
 */

export type MongoErrorCode =
  | 'AUTH_FAILED'
  | 'NOT_AUTHORIZED'
  | 'DNS_ERROR'
  | 'CONNECTION_REFUSED'
  | 'TLS_ERROR'
  | 'TLS_CA_FILE'
  | 'ATLAS_IP_ACCESS_LIST'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'NO_PRIMARY'
  | 'INVALID_CONFIGURATION'
  | 'SECRET_REQUIRED'
  | 'CONNECTION_FAILED';

export interface MappedMongoError {
  code: MongoErrorCode;
  /** Message principal, lisible par un non-spécialiste. */
  message: string;
  /** Piste de résolution. */
  hint?: string;
  /** Extrait technique masqué (≤ 300 caractères). */
  detail?: string;
  /** Statut HTTP conseillé. */
  status: number;
}

export interface MapContext {
  /** Hôte(s) Atlas : un délai dépassé y signifie le plus souvent une IP non autorisée. */
  atlas?: boolean;
}

interface Collected {
  texts: string[];
  codes: (string | number)[];
  names: string[];
}

/** Parcourt l'erreur, ses causes et les erreurs de serveurs de `reason` (sélection de serveur). */
function collect(err: unknown, out: Collected = { texts: [], codes: [], names: [] }, depth = 0): Collected {
  if (depth > 6 || err === null || err === undefined) return out;
  if (typeof err !== 'object') {
    out.texts.push(String(err));
    return out;
  }
  const e = err as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    codeName?: unknown;
    cause?: unknown;
    reason?: { servers?: Map<string, { error?: unknown }> | Record<string, { error?: unknown }> };
    errorLabels?: unknown;
  };
  if (typeof e.name === 'string') out.names.push(e.name);
  if (typeof e.message === 'string') out.texts.push(e.message);
  if (typeof e.code === 'string' || typeof e.code === 'number') out.codes.push(e.code);
  if (typeof e.codeName === 'string') out.codes.push(e.codeName);
  if (e.cause !== undefined && e.cause !== err) collect(e.cause, out, depth + 1);
  const servers = e.reason?.servers;
  if (servers) {
    const list = servers instanceof Map ? [...servers.values()] : Object.values(servers);
    for (const s of list) if (s?.error) collect(s.error, out, depth + 1);
  }
  return out;
}

const RULES: {
  code: MongoErrorCode;
  test: (c: Collected, text: string) => boolean;
}[] = [
  {
    code: 'SECRET_REQUIRED',
    test: (c) => c.names.includes('MongoMissingCredentialsError') || c.codes.includes('SECRET_REQUIRED'),
  },
  {
    code: 'AUTH_FAILED',
    test: (c, t) =>
      c.codes.includes(18) ||
      c.codes.includes('AuthenticationFailed') ||
      /authentication failed|bad auth|auth(?:entication)? error|sasl/i.test(t),
  },
  {
    code: 'NOT_AUTHORIZED',
    test: (c, t) => c.codes.includes(13) || c.codes.includes('Unauthorized') || /not authorized|requires authentication/i.test(t),
  },
  {
    code: 'TLS_CA_FILE',
    test: (c, t) => /tlsCAFile|sslCA|ENOENT.*\.(?:pem|crt|cer)/i.test(t) && (c.codes.includes('ENOENT') || /ENOENT|no such file/i.test(t)),
  },
  {
    code: 'DNS_ERROR',
    test: (c, t) =>
      c.codes.some((x) => x === 'ENOTFOUND' || x === 'EAI_AGAIN' || x === 'ESERVFAIL' || x === 'ENODATA') ||
      /querySrv|queryTxt|getaddrinfo|ENOTFOUND|EAI_AGAIN/i.test(t),
  },
  {
    code: 'TLS_ERROR',
    test: (c, t) =>
      c.codes.some((x) => typeof x === 'string' && /^(?:ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED)/.test(x)) ||
      /certificate|self[- ]signed|ssl routines|ssl3_|\btls\b.*(?:handshake|alert|error)|secure TLS|wrong version number/i.test(t),
  },
  {
    code: 'CONNECTION_REFUSED',
    test: (c, t) => c.codes.includes('ECONNREFUSED') || /ECONNREFUSED/.test(t),
  },
  {
    code: 'INVALID_CONFIGURATION',
    test: (c) =>
      c.names.some((n) => n === 'MongoParseError' || n === 'MongoInvalidArgumentError') ||
      c.codes.includes('INVALID_URI'),
  },
  {
    code: 'NO_PRIMARY',
    test: (_c, t) => /ReplicaSetNoPrimary|no primary|not primary/i.test(t) && !/timed out/i.test(t),
  },
  {
    code: 'TIMEOUT',
    test: (c, t) =>
      c.names.some((n) => n === 'MongoServerSelectionError' || n === 'MongoNetworkTimeoutError' || n === 'MongoOperationTimeoutError') ||
      c.codes.includes('ETIMEDOUT') ||
      /timed out|timeout/i.test(t),
  },
  {
    code: 'NETWORK_ERROR',
    test: (c, t) =>
      c.names.includes('MongoNetworkError') || c.codes.some((x) => x === 'ECONNRESET' || x === 'EPIPE' || x === 'EHOSTUNREACH' || x === 'ENETUNREACH') ||
      /ECONNRESET|socket|connection .* closed/i.test(t),
  },
];

const MESSAGES: Record<MongoErrorCode, { message: string; hint?: string; status: number }> = {
  AUTH_FAILED: {
    message: 'Échec de l’authentification : nom d’utilisateur ou mot de passe incorrect.',
    hint: 'Vérifier le nom d’utilisateur, le mot de passe et la base d’authentification (authSource, souvent « admin »).',
    status: 502,
  },
  NOT_AUTHORIZED: {
    message: 'Connexion établie, mais l’utilisateur n’a pas les droits nécessaires pour cette lecture.',
    hint: 'Accorder au moins le rôle « read » sur la base concernée (ou « readAnyDatabase »).',
    status: 502,
  },
  DNS_ERROR: {
    message: 'Nom d’hôte introuvable (DNS).',
    hint: 'Vérifier l’orthographe de l’adresse du serveur ou du cluster, ainsi que l’accès à Internet.',
    status: 502,
  },
  CONNECTION_REFUSED: {
    message: 'Le serveur a refusé la connexion.',
    hint: 'Vérifier l’adresse et le port, et que MongoDB est bien démarré.',
    status: 502,
  },
  TLS_ERROR: {
    message: 'Échec de la connexion sécurisée (TLS).',
    hint: 'Vérifier l’option TLS et, pour un certificat d’entreprise, le fichier de l’autorité de certification (CA). Les certificats invalides ne sont jamais acceptés.',
    status: 502,
  },
  TLS_CA_FILE: {
    message: 'Fichier de l’autorité de certification (CA) introuvable ou illisible.',
    hint: 'Indiquer le chemin absolu d’un fichier PEM lisible.',
    status: 400,
  },
  ATLAS_IP_ACCESS_LIST: {
    message: 'Le cluster Atlas ne répond pas : l’adresse IP de ce poste n’est probablement pas autorisée.',
    hint: 'Dans Atlas, ouvrir « Network Access », ajouter l’adresse IP actuelle de ce poste à la liste d’accès, puis réessayer.',
    status: 504,
  },
  TIMEOUT: {
    message: 'Délai dépassé : le serveur ne répond pas.',
    hint: 'Vérifier l’adresse, le port, le pare-feu, l’éventuel VPN et le nom du replica set.',
    status: 504,
  },
  NETWORK_ERROR: {
    message: 'La connexion réseau avec le serveur a été interrompue.',
    hint: 'Vérifier le réseau, le pare-feu et l’option TLS.',
    status: 502,
  },
  NO_PRIMARY: {
    message: 'Aucun nœud primaire disponible dans le replica set.',
    hint: 'Vérifier l’état du cluster et le nom du replica set (option replicaSet).',
    status: 502,
  },
  INVALID_CONFIGURATION: {
    message: 'Paramètres de connexion invalides.',
    hint: 'Vérifier l’URI et ses options.',
    status: 400,
  },
  SECRET_REQUIRED: {
    message: 'Un mot de passe est nécessaire pour cette connexion.',
    hint: 'Saisir le mot de passe ou l’enregistrer dans le profil de connexion.',
    status: 400,
  },
  CONNECTION_FAILED: {
    message: 'Connexion au serveur impossible.',
    status: 502,
  },
};

/** Code d'un `MappedMongoError` sous forme d'`ApiError`. */
export class MongoConnectionError extends ApiError {
  readonly mapped: MappedMongoError;
  constructor(mapped: MappedMongoError) {
    super(mapped.status, mapped.code, mapped.message, {
      ...(mapped.hint ? { hint: mapped.hint } : {}),
      ...(mapped.detail ? { detail: mapped.detail } : {}),
    });
    this.name = 'MongoConnectionError';
    this.mapped = mapped;
  }
}

export function mapMongoError(err: unknown, ctx: MapContext = {}): MappedMongoError {
  if (err instanceof MongoConnectionError) return err.mapped;
  const c = collect(err);
  const text = c.texts.join(' | ');
  let code: MongoErrorCode = 'CONNECTION_FAILED';
  for (const rule of RULES) {
    if (rule.test(c, text)) {
      code = rule.code;
      break;
    }
  }
  // Atlas : délai dépassé ou connexion coupée pendant la poignée de main = liste d'accès IP.
  if (ctx.atlas && (code === 'TIMEOUT' || code === 'NETWORK_ERROR')) code = 'ATLAS_IP_ACCESS_LIST';

  const base = MESSAGES[code];
  const first = c.texts.find((t) => t.trim().length > 0);
  const detail = first ? redact(first).replace(/\s+/g, ' ').trim().slice(0, 300) : undefined;
  return {
    code,
    message: base.message,
    ...(base.hint ? { hint: base.hint } : {}),
    ...(detail ? { detail } : {}),
    status: base.status,
  };
}

/** Erreur prête pour `toErrorResponse` (une `ApiError` existante est renvoyée telle quelle). */
export function toConnectionApiError(err: unknown, ctx: MapContext = {}): ApiError {
  if (err instanceof ApiError) return err;
  return new MongoConnectionError(mapMongoError(err, ctx));
}
