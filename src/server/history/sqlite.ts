import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import { ensureDataDirs, type Env } from '../config/paths';
import { ensurePrivateFile } from '../security/fsPerms';
import * as m001 from './migrations/001_init';

/**
 * Accès SQLite via `node:sqlite`, chargé par `process.getBuiltinModule` pour que
 * l'empaqueteur ne tente pas de l'inclure. Tout l'accès SQLite passe par ce fichier :
 * revenir à better-sqlite3 resterait une modification locale.
 */

export type Database = DatabaseSyncType;
export type SqlValue = SQLInputValue;

interface Migration {
  version: number;
  sql: string;
}

const MIGRATIONS: readonly Migration[] = [{ version: m001.version, sql: m001.sql }];

type SqliteModule = typeof import('node:sqlite');

/** Charge `node:sqlite` en filtrant l'avertissement « ExperimentalWarning: SQLite ». */
function loadSqlite(): SqliteModule {
  const original = process.emitWarning;
  process.emitWarning = function filtered(this: NodeJS.Process, warning: string | Error, ...rest: unknown[]) {
    const text = typeof warning === 'string' ? warning : warning.message;
    const type = typeof rest[0] === 'string' ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
    const name = typeof warning === 'string' ? type : warning.name;
    if (name === 'ExperimentalWarning' && /sqlite/i.test(text)) return;
    return (original as (...a: unknown[]) => void).call(this, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    const mod = process.getBuiltinModule('node:sqlite') as SqliteModule | undefined;
    if (!mod?.DatabaseSync) {
      throw new Error('node:sqlite est indisponible : Node.js >= 22.13 est requis.');
    }
    return mod;
  } finally {
    process.emitWarning = original;
  }
}

function migrate(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[]).map((r) => r.version),
  );
  for (const mig of MIGRATIONS) {
    if (applied.has(mig.version)) continue;
    transaction(db, () => {
      db.exec(mig.sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        mig.version,
        new Date().toISOString(),
      );
    });
  }
}

/** Ouvre (ou crée) une base SQLite, applique les PRAGMA et les migrations. */
export function openDatabase(file: string): Database {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA synchronous = NORMAL');
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  for (const suffix of ['', '-wal', '-shm']) ensurePrivateFile(file + suffix);
  return db;
}

/** Ouvre `<dataDir>/history.db` (dossiers 0700, fichiers 0600). */
export function openHistoryDatabase(env: Env = process.env): Database {
  const { historyDb } = ensureDataDirs(env);
  return openDatabase(historyDb);
}

/**
 * Exécute `fn` dans une transaction, annulée en cas d'erreur. Implémentée par SAVEPOINT
 * pour accepter l'imbrication (`db.isTransaction` n'existe pas avant Node 24).
 */
export function transaction<T>(db: Database, fn: () => T): T {
  db.exec('SAVEPOINT dbx_tx');
  try {
    const result = fn();
    db.exec('RELEASE dbx_tx');
    return result;
  } catch (err) {
    db.exec('ROLLBACK TO dbx_tx');
    db.exec('RELEASE dbx_tx');
    throw err;
  }
}

/** Version de schéma appliquée la plus haute. */
export function schemaVersion(db: Database): number {
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null } | undefined;
  return row?.v ?? 0;
}

/** JSON sûr pour une colonne : `null` reste `NULL`. */
export function toJson(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

export function fromJson<T>(text: unknown, fallback: T): T {
  if (typeof text !== 'string') return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
