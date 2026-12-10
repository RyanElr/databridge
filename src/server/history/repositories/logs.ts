import { redact } from '../../security/redact';
import type { LogLevel, LogSource } from '../../types';
import type { Database } from '../sqlite';

export interface LogEntry {
  id: number;
  opId: string;
  ts: number;
  level: LogLevel;
  source: LogSource;
  message: string;
}

interface LogRow {
  id: number;
  op_id: string;
  ts: number;
  level: string;
  source: string;
  message: string;
}

/** Longueur maximale d'un message stocké (les lignes plus longues sont tronquées). */
export const MAX_LOG_MESSAGE = 8 * 1024;

export class LogsRepository {
  constructor(private readonly db: Database) {}

  /** Ajoute une ligne ; le message passe TOUJOURS par `redact()` avant insertion. */
  append(opId: string, level: LogLevel, source: LogSource, message: string, ts: number = Date.now()): LogEntry {
    let clean = redact(String(message));
    if (clean.length > MAX_LOG_MESSAGE) clean = `${clean.slice(0, MAX_LOG_MESSAGE)}…`;
    const r = this.db
      .prepare('INSERT INTO operation_logs (op_id, ts, level, source, message) VALUES (?, ?, ?, ?, ?)')
      .run(opId, ts, level, source, clean);
    return { id: Number(r.lastInsertRowid), opId, ts, level, source, message: clean };
  }

  /** Pagination par curseur : lignes d'identifiant > `afterId`, ordre croissant. */
  list(opId: string, opts: { afterId?: number; limit?: number; level?: LogLevel } = {}): LogEntry[] {
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    const args: (string | number)[] = [opId, opts.afterId ?? 0];
    let sql = 'SELECT * FROM operation_logs WHERE op_id = ? AND id > ?';
    if (opts.level) {
      sql += ' AND level = ?';
      args.push(opts.level);
    }
    sql += ' ORDER BY id ASC LIMIT ?';
    args.push(limit);
    const rows = this.db.prepare(sql).all(...args) as unknown as LogRow[];
    return rows.map((r) => ({
      id: r.id,
      opId: r.op_id,
      ts: r.ts,
      level: r.level as LogLevel,
      source: r.source as LogSource,
      message: r.message,
    }));
  }

  count(opId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM operation_logs WHERE op_id = ?').get(opId) as { n: number };
    return row.n;
  }
}
