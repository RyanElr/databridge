import type { BackupRecord, BackupStatus } from '../../types';
import { fromJson, type Database, type SqlValue } from '../sqlite';

interface BackupRow {
  id: string;
  op_id: string | null;
  connection_id: string | null;
  db_name: string;
  collections_json: string;
  file_path: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
  duration_ms: number;
  origin: string;
  tool_version: string;
  server_version: string | null;
  status: string;
}

function rowToRecord(r: BackupRow): BackupRecord {
  const rec: BackupRecord = {
    id: r.id,
    db: r.db_name,
    collections: fromJson<string[] | 'all'>(r.collections_json, 'all'),
    filePath: r.file_path,
    sizeBytes: r.size_bytes,
    sha256: r.sha256,
    gzip: true,
    createdAt: r.created_at,
    durationMs: r.duration_ms,
    origin: r.origin as BackupRecord['origin'],
    toolVersion: r.tool_version,
    status: r.status as BackupStatus,
  };
  if (r.op_id !== null) rec.opId = r.op_id;
  if (r.connection_id !== null) rec.connectionId = r.connection_id;
  if (r.server_version !== null) rec.serverVersion = r.server_version;
  return rec;
}

export class BackupsRepository {
  constructor(private readonly db: Database) {}

  create(rec: BackupRecord): BackupRecord {
    if (!/^[a-f0-9]{64}$/.test(rec.sha256)) throw new Error('Somme de contrôle SHA-256 invalide.');
    this.db
      .prepare(
        `INSERT INTO backups (id, op_id, connection_id, db_name, collections_json, file_path, size_bytes, sha256,
           created_at, duration_ms, origin, tool_version, server_version, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.opId ?? null,
        rec.connectionId ?? null,
        rec.db,
        JSON.stringify(rec.collections),
        rec.filePath,
        rec.sizeBytes,
        rec.sha256,
        rec.createdAt,
        rec.durationMs,
        rec.origin,
        rec.toolVersion,
        rec.serverVersion ?? null,
        rec.status,
      );
    return this.get(rec.id) as BackupRecord;
  }

  get(id: string): BackupRecord | null {
    const row = this.db.prepare('SELECT * FROM backups WHERE id = ?').get(id) as BackupRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  getByFilePath(filePath: string): BackupRecord | null {
    const row = this.db.prepare('SELECT * FROM backups WHERE file_path = ?').get(filePath) as BackupRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  list(filter: { connectionId?: string; origin?: BackupRecord['origin']; limit?: number } = {}): BackupRecord[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (filter.connectionId) {
      where.push('connection_id = ?');
      args.push(filter.connectionId);
    }
    if (filter.origin) {
      where.push('origin = ?');
      args.push(filter.origin);
    }
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
    const rows = this.db
      .prepare(
        `SELECT * FROM backups ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...args, limit) as unknown as BackupRow[];
    return rows.map(rowToRecord);
  }

  setStatus(id: string, status: BackupStatus): boolean {
    const r = this.db.prepare('UPDATE backups SET status = ? WHERE id = ?').run(status, id);
    return Number(r.changes) > 0;
  }

  /** Supprime l'enregistrement (le fichier est géré par le service de sauvegarde). */
  delete(id: string): boolean {
    const r = this.db.prepare('DELETE FROM backups WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }

  totalSize(): number {
    const row = this.db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS s FROM backups WHERE status = 'ok'").get() as {
      s: number;
    };
    return row.s;
  }
}
