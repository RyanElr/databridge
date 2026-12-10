import { redact } from '../../security/redact';
import type {
  CollectionProgressStatus,
  DbRef,
  DestinationState,
  Operation,
  OperationStatus,
  OperationType,
} from '../../types';
import { fromJson, transaction, type Database, type SqlValue } from '../sqlite';

interface OperationRow {
  id: string;
  type: string;
  status: string;
  phase: string;
  source_conn_id: string | null;
  source_db: string | null;
  dest_conn_id: string | null;
  dest_db: string | null;
  params_json: string;
  dest_state: string;
  idempotency_key: string;
  docs_done: number;
  bytes_done: number;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
}

interface CollectionRow {
  op_id: string;
  source_ns: string;
  target_ns: string | null;
  docs_total: number | null;
  docs_done: number;
  bytes: number | null;
  status: string;
}

export interface StoredOperation extends Operation {
  params: Record<string, unknown>;
  docsDone: number;
  bytesDone: number;
}

export interface NewOperation {
  id: string;
  type: OperationType;
  status: OperationStatus;
  phase?: string;
  sourceRef?: DbRef;
  destRef?: DbRef;
  destState: DestinationState;
  idempotencyKey: string;
  /** Paramètres non sensibles (identifiants de connexion, noms de bases…), jamais de secret. */
  params?: Record<string, unknown>;
  createdAt?: string;
}

export interface OperationUpdate {
  status?: OperationStatus;
  phase?: string;
  destState?: DestinationState;
  docsDone?: number;
  bytesDone?: number;
  startedAt?: string | null;
  endedAt?: string | null;
  durationMs?: number | null;
  error?: { code: string; message: string } | null;
}

export interface OperationCollectionRecord {
  sourceNs: string;
  targetNs: string | null;
  docsTotal: number | null;
  docsDone: number;
  bytes: number | null;
  status: CollectionProgressStatus;
}

function rowToOperation(r: OperationRow): StoredOperation {
  const params = fromJson<Record<string, unknown>>(r.params_json, {});
  const op: StoredOperation = {
    id: r.id,
    type: r.type as OperationType,
    status: r.status as OperationStatus,
    phase: r.phase,
    destState: r.dest_state as DestinationState,
    idempotencyKey: r.idempotency_key,
    createdAt: r.created_at,
    params,
    docsDone: r.docs_done,
    bytesDone: r.bytes_done,
  };
  const srcCollections = Array.isArray(params.sourceCollections) ? (params.sourceCollections as string[]) : undefined;
  if (r.source_conn_id !== null && r.source_db !== null) {
    op.sourceRef = { connectionId: r.source_conn_id, db: r.source_db, ...(srcCollections ? { collections: srcCollections } : {}) };
  }
  if (r.dest_conn_id !== null && r.dest_db !== null) op.destRef = { connectionId: r.dest_conn_id, db: r.dest_db };
  if (r.started_at !== null) op.startedAt = r.started_at;
  if (r.ended_at !== null) op.endedAt = r.ended_at;
  if (r.duration_ms !== null) op.durationMs = r.duration_ms;
  if (r.error_code !== null) op.error = { code: r.error_code, message: r.error_message ?? '' };
  return op;
}

export interface OperationListFilter {
  type?: OperationType;
  status?: OperationStatus;
  limit?: number;
  offset?: number;
}

export class OperationsRepository {
  constructor(private readonly db: Database) {}

  create(input: NewOperation): StoredOperation {
    const params = { ...(input.params ?? {}) };
    if (input.sourceRef?.collections) params.sourceCollections = input.sourceRef.collections;
    const paramsJson = JSON.stringify(params);
    if (redact(paramsJson) !== paramsJson) {
      // Les paramètres ne doivent jamais transporter de secret : refus plutôt que stockage masqué.
      throw new Error('Les paramètres de l’opération contiennent des données sensibles.');
    }
    this.db
      .prepare(
        `INSERT INTO operations (id, type, status, phase, source_conn_id, source_db, dest_conn_id, dest_db, params_json,
           dest_state, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.type,
        input.status,
        input.phase ?? '',
        input.sourceRef?.connectionId ?? null,
        input.sourceRef?.db ?? null,
        input.destRef?.connectionId ?? null,
        input.destRef?.db ?? null,
        paramsJson,
        input.destState,
        input.idempotencyKey,
        input.createdAt ?? new Date().toISOString(),
      );
    return this.get(input.id) as StoredOperation;
  }

  get(id: string): StoredOperation | null {
    const row = this.db.prepare('SELECT * FROM operations WHERE id = ?').get(id) as OperationRow | undefined;
    return row ? rowToOperation(row) : null;
  }

  getByIdempotencyKey(key: string): StoredOperation | null {
    const row = this.db.prepare('SELECT * FROM operations WHERE idempotency_key = ?').get(key) as OperationRow | undefined;
    return row ? rowToOperation(row) : null;
  }

  list(filter: OperationListFilter = {}): StoredOperation[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (filter.type) {
      where.push('type = ?');
      args.push(filter.type);
    }
    if (filter.status) {
      where.push('status = ?');
      args.push(filter.status);
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    const offset = Math.max(filter.offset ?? 0, 0);
    const sql = `SELECT * FROM operations ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`;
    const rows = this.db.prepare(sql).all(...args, limit, offset) as unknown as OperationRow[];
    return rows.map(rowToOperation);
  }

  update(id: string, u: OperationUpdate): StoredOperation | null {
    const sets: string[] = [];
    const args: SqlValue[] = [];
    const set = (col: string, v: SqlValue) => {
      sets.push(`${col} = ?`);
      args.push(v);
    };
    if (u.status !== undefined) set('status', u.status);
    if (u.phase !== undefined) set('phase', u.phase);
    if (u.destState !== undefined) set('dest_state', u.destState);
    if (u.docsDone !== undefined) set('docs_done', Math.max(0, Math.floor(u.docsDone)));
    if (u.bytesDone !== undefined) set('bytes_done', Math.max(0, Math.floor(u.bytesDone)));
    if (u.startedAt !== undefined) set('started_at', u.startedAt);
    if (u.endedAt !== undefined) set('ended_at', u.endedAt);
    if (u.durationMs !== undefined) set('duration_ms', u.durationMs);
    if (u.error !== undefined) {
      set('error_code', u.error?.code ?? null);
      set('error_message', u.error ? redact(u.error.message) : null);
    }
    if (sets.length > 0) {
      this.db.prepare(`UPDATE operations SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
    }
    return this.get(id);
  }

  /** Au démarrage : toute opération restée active est marquée `interrupted`. Renvoie le nombre. */
  markActiveAsInterrupted(now: Date = new Date()): number {
    const r = this.db
      .prepare(
        `UPDATE operations SET status = 'interrupted', ended_at = COALESCE(ended_at, ?)
         WHERE status IN ('queued', 'running', 'cancelling')`,
      )
      .run(now.toISOString());
    return Number(r.changes);
  }

  upsertCollections(opId: string, records: OperationCollectionRecord[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO operation_collections (op_id, source_ns, target_ns, docs_total, docs_done, bytes, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (op_id, source_ns) DO UPDATE SET target_ns = excluded.target_ns, docs_total = excluded.docs_total,
         docs_done = excluded.docs_done, bytes = excluded.bytes, status = excluded.status`,
    );
    transaction(this.db, () => {
      for (const c of records) {
        stmt.run(opId, c.sourceNs, c.targetNs, c.docsTotal, c.docsDone, c.bytes, c.status);
      }
    });
  }

  listCollections(opId: string): OperationCollectionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM operation_collections WHERE op_id = ? ORDER BY source_ns')
      .all(opId) as unknown as CollectionRow[];
    return rows.map((r) => ({
      sourceNs: r.source_ns,
      targetNs: r.target_ns,
      docsTotal: r.docs_total,
      docsDone: r.docs_done,
      bytes: r.bytes,
      status: r.status as CollectionProgressStatus,
    }));
  }

  countByStatus(): Record<string, number> {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM operations GROUP BY status').all() as {
      status: string;
      n: number;
    }[];
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }
}
