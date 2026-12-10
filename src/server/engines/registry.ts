import { ApiError, notFound } from '../http/apiErrors';
import { getRuntime } from '../runtime';
import { getSecretManager } from '../secrets';
import { redact } from '../security/redact';
import type {
  ConnectionProfile,
  ConnectionSecret,
  DatabaseEngine,
  EngineCapabilities,
  EngineKind,
  PrivilegeCheck,
  ServerIdentity,
  ServerInfo,
} from '../types';
import { getClientPool } from './mongodb/clientPool';
import { MongoConnectionError, toConnectionApiError } from './mongodb/errorMapper';
import { transportWarnings } from './mongodb/transport';
import { MongoSession, openMongoSession, type SessionProfile } from './mongodb/session';
import { isAtlasHost } from './mongodb/uri';

/**
 * Registre des moteurs et point d'entrée unique pour ouvrir une session sur une connexion.
 *
 * Lot 1 : seul le « connecteur » (ouverture de session en lecture seule) existe.
 * Lot 2 : `MongoEngine` (migration, sauvegarde, comparaison) s'appuiera sur `getConnector`.
 */

export interface EngineConnector {
  readonly kind: EngineKind;
  readonly capabilities: EngineCapabilities;
  open(profile: SessionProfile, secret: ConnectionSecret | null, opts?: { ephemeral?: boolean }): Promise<MongoSession>;
}

const mongoConnector: EngineConnector = {
  kind: 'mongodb',
  capabilities: { nativeDump: true, namespaceRename: true, serverHash: true, changeStreams: true },
  open: (profile, secret, opts) => openMongoSession(profile, secret, opts),
};

const CONNECTORS: Readonly<Record<EngineKind, EngineConnector>> = Object.freeze({ mongodb: mongoConnector });

export function getConnector(kind: EngineKind): EngineConnector {
  const c = CONNECTORS[kind];
  if (!c) throw new Error(`Moteur de base non pris en charge : ${String(kind)}.`);
  return c;
}

/**
 * Moteur complet (`DatabaseEngine`) : migration, sauvegarde, comparaison (ajout lot 2E).
 * Import dynamique : évite le cycle registre → moteur → migration → registre.
 */
export async function getEngine(kind: EngineKind): Promise<DatabaseEngine> {
  if (kind !== 'mongodb') throw new Error(`Moteur de base non pris en charge : ${String(kind)}.`);
  return (await import('./mongodb/MongoEngine')).mongoEngine;
}

/** Profil enregistré, ou 404. */
export function getProfileOr404(id: string): ConnectionProfile {
  const profile = getRuntime().history().connections.get(id);
  if (!profile) throw notFound('Connexion introuvable.');
  return profile;
}

/**
 * Ouvre une session sur une connexion enregistrée, exécute `fn`, puis rend le client.
 * Toute erreur du pilote est traduite (message lisible, sans secret).
 */
export async function withConnectionSession<T>(
  connectionId: string,
  fn: (session: MongoSession, profile: ConnectionProfile) => Promise<T>,
): Promise<T> {
  const profile = getProfileOr404(connectionId);
  const secret = await (await getSecretManager()).load(profile);
  return withSession(profile, secret, { ephemeral: false }, (s) => fn(s, profile));
}

/** Session jetable sur un brouillon non enregistré. */
export function withDraftSession<T>(
  profile: SessionProfile,
  secret: ConnectionSecret | null,
  fn: (session: MongoSession) => Promise<T>,
): Promise<T> {
  return withSession(profile, secret, { ephemeral: true }, fn);
}

async function withSession<T>(
  profile: SessionProfile,
  secret: ConnectionSecret | null,
  opts: { ephemeral: boolean },
  fn: (session: MongoSession) => Promise<T>,
): Promise<T> {
  const atlas = isAtlasHost(profile.hosts);
  let session: MongoSession | null = null;
  try {
    session = await getConnector('mongodb').open(profile, secret, opts);
    return await fn(session);
  } catch (err) {
    throw toConnectionApiError(err, { atlas });
  } finally {
    await session?.close();
  }
}

/** Ferme les clients ouverts pour une connexion (profil modifié, secret changé, suppression). */
export function invalidateConnection(connectionId: string): Promise<void> {
  return getClientPool().invalidate(connectionId);
}

/* ------------------------------------------------------------------ */
/* Test de connexion                                                   */
/* ------------------------------------------------------------------ */

export interface ConnectionTestError {
  code: string;
  message: string;
  hint?: string;
  detail?: string;
}

export type ConnectionTestResult =
  | {
      success: true;
      latencyMs: number;
      serverInfo: ServerInfo;
      identity: ServerIdentity;
      /** Droits lecture et écriture sur `db` si une base est indiquée, sinon `null`. */
      privileges: PrivilegeCheck[] | null;
      warnings: string[];
    }
  | { success: false; error: ConnectionTestError };

/** Ping, version, identité et, si `db` est fourni, droits. Lecture seule. */
export async function runConnectionTest(
  session: MongoSession,
  profile: SessionProfile,
  db?: string,
): Promise<Extract<ConnectionTestResult, { success: true }>> {
  const latencyMs = await session.ping();
  const [serverInfo, identity] = await Promise.all([session.serverInfo(), session.identity()]);
  const privileges = db
    ? await Promise.all([session.checkPrivileges(db, 'read'), session.checkPrivileges(db, 'write')])
    : null;
  const warnings: string[] = [...transportWarnings(profile)];
  if (privileges?.some((p) => !p.readable)) {
    warnings.push('Les droits ne sont pas lisibles sur ce serveur : ils seront appliqués à l’exécution de l’opération.');
  }
  return { success: true, latencyMs, serverInfo, identity, privileges, warnings };
}

/** Codes d'`ApiError` présentés comme un échec de test (et non comme une erreur HTTP). */
const TEST_FAILURE_CODES = new Set(['SECRET_REQUIRED', 'INVALID_URI', 'INSECURE_AUTH']);

/**
 * Convertit une erreur de connexion en résultat de test lisible (jamais de secret).
 * Renvoie `null` pour les autres erreurs (404, validation…), à relancer par l'appelant.
 */
export function testFailure(err: unknown): Extract<ConnectionTestResult, { success: false }> | null {
  if (err instanceof MongoConnectionError) {
    const m = err.mapped;
    return {
      success: false,
      error: {
        code: m.code,
        message: m.message,
        ...(m.hint ? { hint: m.hint } : {}),
        ...(m.detail ? { detail: m.detail } : {}),
      },
    };
  }
  if (err instanceof ApiError && TEST_FAILURE_CODES.has(err.code)) {
    return { success: false, error: { code: err.code, message: redact(err.message) } };
  }
  return null;
}
