import { randomUUID } from 'node:crypto';
import type { ReportKind, StoredReport } from '../../types';
import type { Database } from '../sqlite';

interface ReportRow {
  id: string;
  op_id: string | null;
  kind: string;
  result: string | null;
  plan_hash: string | null;
  json: string;
  created_at: string;
}

function rowToReport(r: ReportRow): StoredReport {
  return {
    id: r.id,
    opId: r.op_id,
    kind: r.kind as ReportKind,
    result: r.result,
    planHash: r.plan_hash,
    json: r.json,
    createdAt: r.created_at,
  };
}

export interface NewReport<T> {
  id?: string;
  opId?: string | null;
  kind: ReportKind;
  result?: string | null;
  planHash?: string | null;
  /** Le rapport lui-même (sérialisé en JSON). Ne doit contenir aucune valeur de document. */
  report: T;
  createdAt?: string;
}

export class ReportsRepository {
  constructor(private readonly db: Database) {}

  create<T>(input: NewReport<T>): StoredReport {
    const id = input.id ?? randomUUID();
    this.db
      .prepare('INSERT INTO reports (id, op_id, kind, result, plan_hash, json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        id,
        input.opId ?? null,
        input.kind,
        input.result ?? null,
        input.planHash ?? null,
        JSON.stringify(input.report),
        input.createdAt ?? new Date().toISOString(),
      );
    return this.get(id) as StoredReport;
  }

  get(id: string): StoredReport | null {
    const row = this.db.prepare('SELECT * FROM reports WHERE id = ?').get(id) as ReportRow | undefined;
    return row ? rowToReport(row) : null;
  }

  /** Rapport désérialisé, `null` si absent ou illisible. */
  getParsed<T>(id: string): { meta: StoredReport; report: T } | null {
    const meta = this.get(id);
    if (!meta) return null;
    try {
      return { meta, report: JSON.parse(meta.json) as T };
    } catch {
      return null;
    }
  }

  listByOperation(opId: string): StoredReport[] {
    const rows = this.db
      .prepare('SELECT * FROM reports WHERE op_id = ? ORDER BY created_at ASC')
      .all(opId) as unknown as ReportRow[];
    return rows.map(rowToReport);
  }

  attachToOperation(id: string, opId: string): boolean {
    const r = this.db.prepare('UPDATE reports SET op_id = ? WHERE id = ?').run(opId, id);
    return Number(r.changes) > 0;
  }
}
