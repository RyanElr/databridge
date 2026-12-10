import { withConnectionSession } from '@/server/engines/registry';
import { getRuntime } from '@/server/runtime';
import { redactError } from '@/server/security/redact';
import type { BackupRecord, Operation, OperationStatus, OperationType } from '@/server/types';

/**
 * Statistiques du tableau de bord, toutes tirées de SQLite (aucun chiffre inventé) :
 * - connexions enregistrées ;
 * - migrations réussies / échouées (et décompte par type et statut) ;
 * - volume transféré = somme des `bytes_done` (et `docs_done`) des migrations et
 *   restaurations RÉUSSIES, tels qu'enregistrés par ces opérations ;
 * - dernières sauvegardes (sans chemin de fichier) ;
 * - activité récente.
 * Bases accessibles : uniquement sur demande (`probeDatabases`), sinon `null` (inconnu).
 */

const PROBE_TIMEOUT_MS = 15_000;

export interface DatabasesProbe {
  probedAt: string;
  connections: { id: string; name: string; reachable: boolean; databases: number | null; error?: string }[];
}

export interface DashboardStats {
  generatedAt: string;
  connections: { total: number };
  migrations: { succeeded: number; failed: number; cancelled: number; interrupted: number; running: number; total: number };
  operations: { total: number; running: number; byType: Record<OperationType, Record<OperationStatus, number>> };
  transferred: { bytes: number; documents: number; operations: number };
  backups: {
    total: number;
    totalSizeBytes: number;
    latest: Omit<BackupRecord, 'filePath'>[];
  };
  recentActivity: Pick<Operation, 'id' | 'type' | 'status' | 'phase' | 'destState' | 'createdAt' | 'startedAt' | 'endedAt' | 'durationMs' | 'sourceRef' | 'destRef' | 'error'>[];
  /** Nombre de bases accessibles (somme sur les connexions joignables), `null` si inconnu. */
  accessibleDatabases: number | null;
  /** Vrai si au moins une connexion n'a pas répondu (le nombre ne couvre alors que les connexions joignables). */
  accessibleDatabasesPartial: boolean;
  databasesProbe: DatabasesProbe | null;
}

const TYPES: OperationType[] = ['migration', 'backup', 'restore', 'compare', 'import'];
const STATUSES: OperationStatus[] = ['queued', 'running', 'cancelling', 'cancelled', 'failed', 'succeeded', 'interrupted'];

function emptyStatusMap(): Record<OperationStatus, number> {
  return Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<OperationStatus, number>;
}

async function probeDatabases(): Promise<DatabasesProbe> {
  const profiles = getRuntime().history().connections.list();
  const connections = await Promise.all(
    profiles.map(async (p) => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const count = await Promise.race([
          withConnectionSession(p.id, async (s) => (await s.listDatabases()).length),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Délai dépassé.')), PROBE_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
        return { id: p.id, name: p.name, reachable: true, databases: count };
      } catch (err) {
        return { id: p.id, name: p.name, reachable: false, databases: null, error: redactError(err) };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }),
  );
  return { probedAt: new Date().toISOString(), connections };
}

export async function computeDashboardStats(opts: { probeDatabases?: boolean } = {}): Promise<DashboardStats> {
  const h = getRuntime().history();
  const db = h.db;

  const connections = (db.prepare('SELECT COUNT(*) AS n FROM connections').get() as { n: number }).n;

  const byType = Object.fromEntries(TYPES.map((t) => [t, emptyStatusMap()])) as DashboardStats['operations']['byType'];
  let total = 0;
  let running = 0;
  const rows = db.prepare('SELECT type, status, COUNT(*) AS n FROM operations GROUP BY type, status').all() as {
    type: OperationType;
    status: OperationStatus;
    n: number;
  }[];
  for (const r of rows) {
    if (byType[r.type] && r.status in byType[r.type]) byType[r.type][r.status] = r.n;
    total += r.n;
    if (r.status === 'running' || r.status === 'queued' || r.status === 'cancelling') running += r.n;
  }
  const mig = byType.migration;
  const migrations = {
    succeeded: mig.succeeded,
    failed: mig.failed,
    cancelled: mig.cancelled,
    interrupted: mig.interrupted,
    running: mig.running + mig.queued + mig.cancelling,
    total: STATUSES.reduce((s, st) => s + mig[st], 0),
  };

  const t = db
    .prepare(
      `SELECT COALESCE(SUM(bytes_done), 0) AS bytes, COALESCE(SUM(docs_done), 0) AS docs, COUNT(*) AS n
       FROM operations WHERE type IN ('migration', 'restore') AND status = 'succeeded'`,
    )
    .get() as { bytes: number; docs: number; n: number };

  const backupsTotal = (db.prepare('SELECT COUNT(*) AS n FROM backups').get() as { n: number }).n;
  const latest = h.backups.list({ limit: 5 }).map(({ filePath: _f, ...rest }) => rest);

  const recentActivity = h.operations.list({ limit: 10 }).map((o) => ({
    id: o.id,
    type: o.type,
    status: o.status,
    phase: o.phase,
    destState: o.destState,
    createdAt: o.createdAt,
    ...(o.startedAt ? { startedAt: o.startedAt } : {}),
    ...(o.endedAt ? { endedAt: o.endedAt } : {}),
    ...(o.durationMs !== undefined ? { durationMs: o.durationMs } : {}),
    ...(o.sourceRef ? { sourceRef: o.sourceRef } : {}),
    ...(o.destRef ? { destRef: o.destRef } : {}),
    ...(o.error ? { error: o.error } : {}),
  }));

  let databasesProbe: DatabasesProbe | null = null;
  let accessibleDatabases: number | null = null;
  if (opts.probeDatabases) {
    databasesProbe = await probeDatabases();
    const reachable = databasesProbe.connections.filter((c) => c.reachable);
    accessibleDatabases = reachable.length > 0 ? reachable.reduce((s, c) => s + (c.databases ?? 0), 0) : null;
  }

  return {
    generatedAt: new Date().toISOString(),
    connections: { total: connections },
    migrations,
    operations: { total, running, byType },
    transferred: { bytes: t.bytes, documents: t.docs, operations: t.n },
    backups: { total: backupsTotal, totalSizeBytes: h.backups.totalSize(), latest },
    recentActivity,
    accessibleDatabases,
    accessibleDatabasesPartial: databasesProbe ? databasesProbe.connections.some((c) => !c.reachable) : false,
    databasesProbe,
  };
}
