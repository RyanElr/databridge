import type { MongoClientOptions } from 'mongodb';
import { ApiError } from '../../http/apiErrors';
import { uriContainsPassword } from '../../security/redact';
import type { ConnectionProfile, ConnectionSecret, ConnectionTls, MongoScheme } from '../../types';
import { uriOptionsSchema, type ConnectionDraft } from '../../validation/connection';
import { assertSafeAuthTransport } from './transport';

/**
 * Construction et analyse des URI MongoDB (mode URI ou champs séparés).
 *
 * Principe : le profil enregistré ne contient JAMAIS de mot de passe. L'URI est toujours
 * reconstruite à partir des champs structurés du profil :
 * - pour le pilote Node : URI SANS identifiants + `auth: { username, password }` en option
 *   (le mot de passe n'apparaît dans aucune chaîne) ;
 * - pour les outils (`mongodump`/`mongorestore`, via un fichier de configuration 0600) :
 *   URI complète, utilisateur et mot de passe encodés par `encodeURIComponent`.
 */

/** Champs d'un profil nécessaires à la construction d'une URI. */
export type UriFields = Pick<
  ConnectionProfile,
  'scheme' | 'hosts' | 'username' | 'authSource' | 'authMechanism' | 'tls' | 'options'
>;

export interface ParsedMongoUri {
  scheme: MongoScheme;
  hosts: string[];
  username?: string;
  password?: string;
  /** Base indiquée dans le chemin (`/base`), qui sert d'authSource par défaut. */
  defaultDb?: string;
  /** Options d'URI, clés telles que saisies. */
  options: Record<string, string>;
}

/** Mécanismes qui exigent un mot de passe. */
const PASSWORD_MECHANISMS = new Set(['DEFAULT', 'SCRAM-SHA-256', 'SCRAM-SHA-1', 'PLAIN']);

/** Options extraites vers des champs dédiés du profil (comparaison insensible à la casse). */
const EXTRACTED_OPTIONS = new Set(['authsource', 'authmechanism', 'tls', 'ssl', 'tlscafile', 'sslca']);

/** Délais courts : une application locale doit répondre vite, même face à un serveur injoignable. */
export const CLIENT_DEFAULTS = {
  appName: 'databridge',
  serverSelectionTimeoutMS: 8_000,
  connectTimeoutMS: 8_000,
  socketTimeoutMS: 60_000,
  maxPoolSize: 4,
  minPoolSize: 0,
  maxIdleTimeMS: 60_000,
  waitQueueTimeoutMS: 15_000,
} as const satisfies MongoClientOptions;

const HOST_RE = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9._%-]*[A-Za-z0-9])?)(?::(\d{1,5}))?$/;

export class InvalidUriError extends ApiError {
  constructor(message: string) {
    super(400, 'INVALID_URI', message);
    this.name = 'InvalidUriError';
  }
}

export class MissingSecretError extends ApiError {
  constructor() {
    super(
      400,
      'SECRET_REQUIRED',
      'Un mot de passe est nécessaire pour cette connexion : le saisir ou l’enregistrer dans le profil de connexion.',
    );
    this.name = 'MissingSecretError';
  }
}

function isValidHostList(s: string): boolean {
  if (s.length === 0) return false;
  return s.split(',').every((h) => {
    const m = HOST_RE.exec(h);
    return m !== null && (m[1] === undefined || Number(m[1]) <= 65535);
  });
}

/**
 * Décode une composante d'identifiant. Une valeur visiblement non encodée (caractères
 * réservés bruts, `%` non suivi de deux chiffres hexadécimaux) est conservée telle quelle :
 * on accepte ainsi un mot de passe collé sans encodage.
 */
export function decodeCredential(value: string): string {
  if (/[@/?#[\]]/.test(value) || /%(?![0-9A-Fa-f]{2})/.test(value)) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

function parseQuery(query: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of query.split('&')) {
    if (part === '') continue;
    const eq = part.indexOf('=');
    const key = safeDecode(eq === -1 ? part : part.slice(0, eq));
    const value = eq === -1 ? '' : safeDecode(part.slice(eq + 1));
    if (key !== '') out[key] = value;
  }
  return out;
}

/**
 * Analyse une URI `mongodb://` ou `mongodb+srv://`.
 * Accepte un mot de passe non encodé contenant `@ : / ? # %` (repli sur le dernier `@`
 * suivi d'une liste d'hôtes valide).
 */
export function parseMongoUri(uri: string): ParsedMongoUri {
  const input = uri.trim();
  const m = /^(mongodb(?:\+srv)?):\/\//i.exec(input);
  if (!m) throw new InvalidUriError('L’URI doit commencer par mongodb:// ou mongodb+srv://.');
  const scheme = (m[1] as string).toLowerCase() as MongoScheme;
  const rest = input.slice(m[0].length);

  let userinfo: string | null = null;
  let hostsPart: string;
  let tail: string;

  // 1) Cas normal (identifiants correctement encodés) : l'autorité s'arrête au premier / ? #.
  const authEnd = rest.search(/[/?#]/);
  const authority = authEnd === -1 ? rest : rest.slice(0, authEnd);
  const at = authority.lastIndexOf('@');
  const strictHosts = at === -1 ? authority : authority.slice(at + 1);
  if (isValidHostList(strictHosts)) {
    userinfo = at === -1 ? null : authority.slice(0, at);
    hostsPart = strictHosts;
    tail = authEnd === -1 ? '' : rest.slice(authEnd);
  } else {
    // 2) Repli : identifiants non encodés. On cherche le dernier `@` suivi d'une liste d'hôtes.
    let found = -1;
    let foundEnd = -1;
    for (let i = rest.lastIndexOf('@'); i >= 0; i = i === 0 ? -1 : rest.lastIndexOf('@', i - 1)) {
      const after = rest.slice(i + 1);
      const end = after.search(/[/?#]/);
      const candidate = end === -1 ? after : after.slice(0, end);
      if (isValidHostList(candidate)) {
        found = i;
        foundEnd = end === -1 ? rest.length : i + 1 + end;
        break;
      }
    }
    if (found === -1) throw new InvalidUriError('Liste d’hôtes absente ou invalide dans l’URI.');
    userinfo = rest.slice(0, found);
    hostsPart = rest.slice(found + 1, foundEnd);
    tail = rest.slice(foundEnd);
  }

  const parsed: ParsedMongoUri = { scheme, hosts: hostsPart.split(','), options: {} };

  if (userinfo !== null) {
    const colon = userinfo.indexOf(':');
    const rawUser = colon === -1 ? userinfo : userinfo.slice(0, colon);
    const user = decodeCredential(rawUser);
    if (user.length === 0) throw new InvalidUriError('Nom d’utilisateur vide dans l’URI.');
    parsed.username = user;
    if (colon !== -1) {
      const pwd = decodeCredential(userinfo.slice(colon + 1));
      if (pwd.length > 0) parsed.password = pwd;
    }
  }

  // Le fragment n'a pas de sens dans une URI MongoDB : ignoré.
  const hash = tail.indexOf('#');
  const noFragment = hash === -1 ? tail : tail.slice(0, hash);
  const q = noFragment.indexOf('?');
  const pathPart = q === -1 ? noFragment : noFragment.slice(0, q);
  const query = q === -1 ? '' : noFragment.slice(q + 1);
  const db = safeDecode(pathPart.replace(/^\//, ''));
  if (db !== '') parsed.defaultDb = db;
  parsed.options = parseQuery(query);

  if (scheme === 'mongodb+srv') {
    if (parsed.hosts.length !== 1) throw new InvalidUriError('mongodb+srv : un seul hôte exactement.');
    if (/:\d+$/.test(parsed.hosts[0] ?? '')) throw new InvalidUriError('mongodb+srv : aucun port autorisé.');
  }
  return parsed;
}

function lowerKeyLookup(options: Record<string, string>, key: string): string | undefined {
  const k = Object.keys(options).find((o) => o.toLowerCase() === key.toLowerCase());
  return k === undefined ? undefined : options[k];
}

function isTrue(v: string | undefined): boolean {
  return v !== undefined && /^(true|1|yes)$/i.test(v.trim());
}
function isFalse(v: string | undefined): boolean {
  return v !== undefined && /^(false|0|no)$/i.test(v.trim());
}

/** Profil (sans id ni dates) et mot de passe éventuel, issus d'un brouillon validé. */
export interface DraftConversion {
  fields: Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt' | 'lastIdentity' | 'lastTestedAt'>;
  /** Mot de passe saisi (champ dédié, sinon extrait de l'URI). Jamais stocké dans le profil. */
  password: string | undefined;
}

/** Convertit un brouillon de connexion (Zod déjà appliqué) en champs de profil + secret. */
export function draftToProfile(draft: ConnectionDraft): DraftConversion {
  if (draft.mode === 'fields') {
    const fields = {
      name: draft.name,
      engine: 'mongodb' as const,
      mode: 'fields' as const,
      scheme: draft.scheme,
      hosts: draft.hosts,
      ...(draft.username !== undefined ? { username: draft.username } : {}),
      ...(draft.authSource !== undefined ? { authSource: draft.authSource } : {}),
      ...(draft.authMechanism !== undefined ? { authMechanism: draft.authMechanism } : {}),
      tls: normalizeTls(draft.tls),
      options: draft.options,
      secretStorage: draft.secretStorage,
    };
    assertSafeAuthTransport(fields);
    return { fields: { ...fields, uriWithoutPassword: buildMongoUri(fields, null) }, password: draft.password };
  }

  const parsed = parseMongoUri(draft.uri);
  const options: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.options)) {
    if (!EXTRACTED_OPTIONS.has(k.toLowerCase())) options[k] = v;
  }
  const check = uriOptionsSchema.safeParse(options);
  if (!check.success) {
    const first = check.error.issues[0];
    const key = first?.path.map(String).join('.') ?? '';
    throw new InvalidUriError(`Option d’URI refusée${key ? ` (${key})` : ''} : ${(first?.message ?? 'invalide').replace(/\.$/, '')}.`);
  }

  const tlsOpt = lowerKeyLookup(parsed.options, 'tls') ?? lowerKeyLookup(parsed.options, 'ssl');
  const tlsEnabled = parsed.scheme === 'mongodb+srv' ? !isFalse(tlsOpt) : isTrue(tlsOpt);
  const caFile = draft.tlsCaFile ?? lowerKeyLookup(parsed.options, 'tlsCAFile') ?? lowerKeyLookup(parsed.options, 'sslCA');
  const authSource =
    lowerKeyLookup(parsed.options, 'authSource') ?? (parsed.username !== undefined ? parsed.defaultDb : undefined);
  const authMechanism = lowerKeyLookup(parsed.options, 'authMechanism');

  const fields = {
    name: draft.name,
    engine: 'mongodb' as const,
    mode: 'uri' as const,
    scheme: parsed.scheme,
    hosts: parsed.hosts,
    ...(parsed.username !== undefined ? { username: parsed.username } : {}),
    ...(authSource ? { authSource } : {}),
    ...(authMechanism ? { authMechanism: authMechanism.toUpperCase() } : {}),
    tls: normalizeTls({ enabled: tlsEnabled, ...(caFile ? { caFile } : {}) }),
    options: check.data,
    secretStorage: draft.secretStorage,
  };
  const password = draft.password ?? parsed.password;
  if (password !== undefined && fields.username === undefined) {
    throw new InvalidUriError('Un nom d’utilisateur est obligatoire avec un mot de passe.');
  }
  assertSafeAuthTransport(fields);
  return { fields: { ...fields, uriWithoutPassword: buildMongoUri(fields, null) }, password };
}

function normalizeTls(tls: ConnectionTls): ConnectionTls {
  return { enabled: tls.enabled, ...(tls.caFile ? { caFile: tls.caFile } : {}) };
}

/** Options de requête dans l'ordre : authentification, TLS, puis options libres. */
function queryEntries(f: UriFields): [string, string][] {
  const entries: [string, string][] = [];
  if (f.authSource) entries.push(['authSource', f.authSource]);
  if (f.authMechanism && f.authMechanism !== 'DEFAULT') entries.push(['authMechanism', f.authMechanism]);
  if (f.tls.enabled) entries.push(['tls', 'true']);
  else if (f.scheme === 'mongodb+srv') entries.push(['tls', 'false']);
  if (f.tls.enabled && f.tls.caFile) entries.push(['tlsCAFile', f.tls.caFile]);
  for (const [k, v] of Object.entries(f.options)) {
    if (!EXTRACTED_OPTIONS.has(k.toLowerCase())) entries.push([k, v]);
  }
  return entries;
}

/**
 * Construit une URI. `password === null` : URI sans mot de passe (affichage, profil).
 * Avec mot de passe : URI complète destinée UNIQUEMENT au fichier de configuration 0600
 * des outils. Utilisateur et mot de passe sont encodés par `encodeURIComponent`.
 */
export function buildMongoUri(f: UriFields, password: string | null, opts: { includeUsername?: boolean } = {}): string {
  const includeUser = opts.includeUsername ?? true;
  let auth = '';
  if (includeUser && f.username) {
    auth = encodeURIComponent(f.username);
    if (password !== null) auth += `:${encodeURIComponent(password)}`;
    auth += '@';
  } else if (password !== null) {
    throw new InvalidUriError('Un nom d’utilisateur est obligatoire avec un mot de passe.');
  }
  const query = queryEntries(f)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `${f.scheme}://${auth}${f.hosts.join(',')}/${query ? `?${query}` : ''}`;
}

/** Vrai si le mécanisme d'authentification exige un mot de passe. */
export function requiresPassword(f: Pick<UriFields, 'username' | 'authMechanism'>): boolean {
  if (!f.username) return false;
  return PASSWORD_MECHANISMS.has((f.authMechanism ?? 'DEFAULT').toUpperCase());
}

/** Configuration d'un `MongoClient` : URI sans identifiants + options (dont `auth`). */
export interface MongoClientConfig {
  /** URI sans utilisateur ni mot de passe : peut apparaître dans un message sans risque. */
  uri: string;
  options: MongoClientOptions;
}

/** Construit la configuration du pilote. Le mot de passe ne figure que dans `options.auth`. */
export function buildClientConfig(f: UriFields, secret: ConnectionSecret | null): MongoClientConfig {
  // Profils enregistrés avant cette règle : PLAIN sans TLS hors bouclage refusé à l'usage aussi.
  assertSafeAuthTransport(f);
  if (requiresPassword(f) && (secret === null || secret.password.length === 0)) {
    throw new MissingSecretError();
  }
  const uri = buildMongoUri(f, null, { includeUsername: false });
  if (uriContainsPassword(uri)) throw new InvalidUriError('L’URI ne doit pas contenir de mot de passe.');

  const userKeys = new Set(Object.keys(f.options).map((k) => k.toLowerCase()));
  const options: MongoClientOptions = {};
  for (const [k, v] of Object.entries(CLIENT_DEFAULTS)) {
    if (!userKeys.has(k.toLowerCase())) (options as Record<string, unknown>)[k] = v;
  }
  // Ce module ne fait que lire : aucune écriture ne doit être rejouée.
  options.retryWrites = false;
  if (f.username) {
    options.auth =
      secret && secret.password.length > 0 ? { username: f.username, password: secret.password } : { username: f.username };
  }
  return { uri, options };
}

/** Vrai si un hôte du profil désigne MongoDB Atlas. */
export function isAtlasHost(hosts: readonly string[]): boolean {
  return hosts.some((h) => /\.mongodb(?:-dev|-qa)?\.net(?::\d+)?$/i.test(h.trim()));
}
