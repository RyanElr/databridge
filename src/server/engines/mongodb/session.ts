import type { MongoClient } from 'mongodb';
import { badRequest } from '../../http/apiErrors';
import type {
  CollectionSummary,
  ConnectionProfile,
  ConnectionSecret,
  DatabaseSummary,
  EngineSession,
  PrivilegeCheck,
  ServerIdentity,
  ServerInfo,
} from '../../types';
import { checkDbName } from '../../validation/names';
import { getClientPool, type ClientFactory, type ClientLease } from './clientPool';
import { isDatabaseEmpty, listCollections, listDatabases } from './explorer';
import { captureIdentity } from './identity';
import { checkPrivileges } from './privileges';
import { buildClientConfig, type UriFields } from './uri';
import { getServerInfo } from './versions';

/**
 * Session MongoDB en LECTURE SEULE implémentant `EngineSession`.
 * Le client vient du pool (profil enregistré) ou est jetable (brouillon).
 * `close()` rend le client au pool, ou le ferme s'il est jetable.
 */

export type SessionProfile = UriFields & Pick<ConnectionProfile, 'id'>;

export class MongoSession implements EngineSession {
  private closed = false;

  constructor(
    readonly client: MongoClient,
    private readonly profile: SessionProfile,
    private readonly onClose: () => Promise<void> | void,
  ) {}

  private db(name: string): string {
    const check = checkDbName(name, 'source');
    if (!check.ok) throw badRequest(check.reason ?? 'Nom de base invalide.');
    return name;
  }

  /** Aller-retour minimal (ms). */
  async ping(): Promise<number> {
    const start = performance.now();
    await this.client.db('admin').command({ ping: 1 });
    return Math.round(performance.now() - start);
  }

  serverInfo(): Promise<ServerInfo> {
    return getServerInfo(this.client, this.profile.hosts);
  }

  identity(): Promise<ServerIdentity> {
    return captureIdentity(this.client, { scheme: this.profile.scheme, seedHosts: this.profile.hosts });
  }

  listDatabases(): Promise<DatabaseSummary[]> {
    return listDatabases(this.client);
  }

  async listCollections(db: string): Promise<CollectionSummary[]> {
    return listCollections(this.client, this.db(db));
  }

  isDatabaseEmpty(db: string): Promise<boolean> {
    return isDatabaseEmpty(this.client, db);
  }

  checkPrivileges(db: string, need: 'read' | 'write'): Promise<PrivilegeCheck> {
    return checkPrivileges(this.client, db, need);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.onClose();
  }
}

export interface OpenOptions {
  /** Client jetable fermé à `close()` (brouillon non enregistré). */
  ephemeral?: boolean;
  /** Fabrique de client (tests). */
  factory?: ClientFactory;
}

/** Ouvre une session : la connexion (et l'authentification) a lieu ici. */
export async function openMongoSession(
  profile: SessionProfile,
  secret: ConnectionSecret | null,
  opts: OpenOptions = {},
): Promise<MongoSession> {
  const config = buildClientConfig(profile, secret);
  if (opts.ephemeral) {
    const { MongoClient } = await import('mongodb');
    const client = opts.factory ? opts.factory(config) : new MongoClient(config.uri, config.options);
    try {
      await client.connect();
    } catch (err) {
      await client.close(true).catch(() => {});
      throw err;
    }
    return new MongoSession(client, profile, () => client.close(true).catch(() => {}));
  }
  const lease: ClientLease = await getClientPool().acquire(profile.id, config);
  return new MongoSession(lease.client, profile, () => lease.release());
}
