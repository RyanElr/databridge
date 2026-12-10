import { randomUUID } from 'node:crypto';
import { ApiError, ErrorCodes } from '../../http/apiErrors';
import { uriContainsPassword } from '../../security/redact';
import type { ConnectionProfile, ServerIdentity } from '../../types';
import { fromJson, toJson, transaction, type Database } from '../sqlite';

interface ConnectionRow {
  id: string;
  name: string;
  engine: string;
  mode: string;
  uri_without_password: string | null;
  scheme: string;
  hosts_json: string;
  username: string | null;
  auth_source: string | null;
  auth_mechanism: string | null;
  tls_json: string;
  options_json: string;
  secret_storage: string;
  last_identity_json: string | null;
  last_tested_at: string | null;
  created_at: string;
  updated_at: string;
}

export type NewConnection = Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'> & { id?: string };
export type ConnectionPatch = Partial<Omit<ConnectionProfile, 'id' | 'engine' | 'createdAt' | 'updatedAt'>>;

function rowToProfile(r: ConnectionRow): ConnectionProfile {
  const profile: ConnectionProfile = {
    id: r.id,
    name: r.name,
    engine: r.engine as ConnectionProfile['engine'],
    mode: r.mode as ConnectionProfile['mode'],
    scheme: r.scheme as ConnectionProfile['scheme'],
    hosts: fromJson<string[]>(r.hosts_json, []),
    tls: fromJson<ConnectionProfile['tls']>(r.tls_json, { enabled: false }),
    options: fromJson<Record<string, string>>(r.options_json, {}),
    secretStorage: r.secret_storage as ConnectionProfile['secretStorage'],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  if (r.uri_without_password !== null) profile.uriWithoutPassword = r.uri_without_password;
  if (r.username !== null) profile.username = r.username;
  if (r.auth_source !== null) profile.authSource = r.auth_source;
  if (r.auth_mechanism !== null) profile.authMechanism = r.auth_mechanism;
  const identity = fromJson<ServerIdentity | null>(r.last_identity_json, null);
  if (identity) profile.lastIdentity = identity;
  if (r.last_tested_at !== null) profile.lastTestedAt = r.last_tested_at;
  return profile;
}

/**
 * Refuse tout profil contenant encore un mot de passe : URI avec `user:motdepasse@`,
 * ou option dont le nom évoque un secret.
 */
export function assertNoSecretInProfile(p: Partial<ConnectionProfile>): void {
  if (p.uriWithoutPassword !== undefined && uriContainsPassword(p.uriWithoutPassword)) {
    throw new ApiError(
      400,
      ErrorCodes.SECRET_IN_URI,
      'L’URI enregistrée ne doit pas contenir de mot de passe.',
    );
  }
  if (p.options) {
    for (const [k, v] of Object.entries(p.options)) {
      if (/password|secret|token|credential|authMechanismProperties/i.test(k)) {
        throw new ApiError(400, ErrorCodes.SECRET_IN_URI, `Option sensible interdite dans un profil : ${k}.`);
      }
      if (/^mongodb(\+srv)?:\/\//i.test(v) && uriContainsPassword(v)) {
        throw new ApiError(400, ErrorCodes.SECRET_IN_URI, 'Une option contient une URI avec un mot de passe.');
      }
    }
  }
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

export class ConnectionsRepository {
  constructor(private readonly db: Database) {}

  list(): ConnectionProfile[] {
    const rows = this.db.prepare('SELECT * FROM connections ORDER BY name COLLATE NOCASE').all() as unknown as ConnectionRow[];
    return rows.map(rowToProfile);
  }

  get(id: string): ConnectionProfile | null {
    const row = this.db.prepare('SELECT * FROM connections WHERE id = ?').get(id) as ConnectionRow | undefined;
    return row ? rowToProfile(row) : null;
  }

  getByName(name: string): ConnectionProfile | null {
    const row = this.db.prepare('SELECT * FROM connections WHERE name = ?').get(name) as ConnectionRow | undefined;
    return row ? rowToProfile(row) : null;
  }

  create(input: NewConnection, now: Date = new Date()): ConnectionProfile {
    assertNoSecretInProfile(input);
    const ts = now.toISOString();
    const id = input.id ?? randomUUID();
    try {
      this.db
        .prepare(
          `INSERT INTO connections (id, name, engine, mode, uri_without_password, scheme, hosts_json, username,
             auth_source, auth_mechanism, tls_json, options_json, secret_storage, last_identity_json, last_tested_at,
             created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          input.engine,
          input.mode,
          input.uriWithoutPassword ?? null,
          input.scheme,
          JSON.stringify(input.hosts),
          input.username ?? null,
          input.authSource ?? null,
          input.authMechanism ?? null,
          JSON.stringify(input.tls),
          JSON.stringify(input.options),
          input.secretStorage,
          toJson(input.lastIdentity),
          input.lastTestedAt ?? null,
          ts,
          ts,
        );
    } catch (err) {
      if (isUniqueViolation(err)) throw new ApiError(409, 'CONNECTION_NAME_TAKEN', 'Une connexion porte déjà ce nom.');
      throw err;
    }
    return this.get(id) as ConnectionProfile;
  }

  update(id: string, patch: ConnectionPatch, now: Date = new Date()): ConnectionProfile | null {
    return transaction(this.db, () => {
      const current = this.get(id);
      if (!current) return null;
      const next: ConnectionProfile = { ...current, ...patch, id, updatedAt: now.toISOString() };
      assertNoSecretInProfile(next);
      try {
        this.db
          .prepare(
            `UPDATE connections SET name = ?, mode = ?, uri_without_password = ?, scheme = ?, hosts_json = ?,
               username = ?, auth_source = ?, auth_mechanism = ?, tls_json = ?, options_json = ?, secret_storage = ?,
               last_identity_json = ?, last_tested_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            next.name,
            next.mode,
            next.uriWithoutPassword ?? null,
            next.scheme,
            JSON.stringify(next.hosts),
            next.username ?? null,
            next.authSource ?? null,
            next.authMechanism ?? null,
            JSON.stringify(next.tls),
            JSON.stringify(next.options),
            next.secretStorage,
            toJson(next.lastIdentity),
            next.lastTestedAt ?? null,
            next.updatedAt,
            id,
          );
      } catch (err) {
        if (isUniqueViolation(err)) throw new ApiError(409, 'CONNECTION_NAME_TAKEN', 'Une connexion porte déjà ce nom.');
        throw err;
      }
      return this.get(id);
    });
  }

  /** Enregistre l'identité constatée lors d'un test réussi. */
  recordTest(id: string, identity: ServerIdentity, now: Date = new Date()): void {
    this.db
      .prepare('UPDATE connections SET last_identity_json = ?, last_tested_at = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(identity), now.toISOString(), now.toISOString(), id);
  }

  /** Supprime le profil uniquement (jamais la base distante). */
  delete(id: string): boolean {
    const r = this.db.prepare('DELETE FROM connections WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }
}
