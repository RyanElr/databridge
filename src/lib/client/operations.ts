/**
 * Client des routes d'opérations (migrations, sauvegardes, restaurations, comparaisons,
 * rapports, journal, tableau de bord). Types importés en `import type` seulement :
 * aucun code serveur n'entre dans le paquet du navigateur.
 */
import type { DashboardStats } from '@/app/api/dashboard/_lib/stats';
import type { LogsPage, OperationDetail, OperationListResult, OperationView } from '@/app/api/operations/_lib/service';
import type { ArchiveInspectionDTO } from '@/server/backup/archiveInspect';
import type { DeleteResult, DownloadTicket, VerifyResult } from '@/server/backup/backupService';
import type { ImportResult } from '@/server/backup/importService';
import type { RestoreDetail, RestoreDryRunReport } from '@/server/backup/restoreService';
import type { BackupDTO } from '@/server/backup/shared';
import type { MigrationDryRun } from '@/server/migration/planner';
import type { ReportView } from '@/server/reports/export';
import type {
  CompareLevel,
  LogLevel,
  Operation,
  OperationStatus,
  OperationType,
  ReadPreferenceMode,
} from '@/server/types';
import { api, type RequestOptions } from './api';

export type {
  ArchiveInspectionDTO,
  BackupDTO,
  DashboardStats,
  DeleteResult,
  DownloadTicket,
  ImportResult,
  LogsPage,
  MigrationDryRun,
  OperationDetail,
  OperationListResult,
  OperationView,
  ReportView,
  RestoreDetail,
  RestoreDryRunReport,
  VerifyResult,
};

export interface StartResult {
  opId: string;
  created: boolean;
  operation: Operation;
}

export interface BackupDetail {
  backup: BackupDTO;
  inspection: ArchiveInspectionDTO | null;
  inspectedAt: string | null;
}

export interface MigrationPlanBody {
  source: { connectionId: string; db: string; collections?: string[] };
  destination: { connectionId: string; db: string };
  verify: CompareLevel;
  tuning: {
    readPreference?: ReadPreferenceMode;
    numParallelCollections?: number;
    numInsertionWorkersPerCollection?: number;
  };
  /** `dbHash` sur la source (empreintes S0 / S1) : explicite, désactivé par défaut. */
  hashSource?: boolean;
}

export interface StartWithDryRunBody {
  dryRunId: string;
  planHash: string;
  confirmation: string;
}

export interface BackupBody {
  connectionId: string;
  db: string;
  collections: string[] | 'all';
  tuning: { readPreference?: ReadPreferenceMode; numParallelCollections?: number };
}

export interface RestoreBody {
  backupId: string;
  archiveDb: string;
  destination: { connectionId: string; db: string };
  collections: string[] | 'all';
  verify: CompareLevel;
  tuning: { numInsertionWorkersPerCollection?: number };
}

export interface CompareBody {
  a: { connectionId: string; db: string; collections?: string[] };
  b: { connectionId: string; db: string; collections?: string[] };
  level: CompareLevel;
  fieldPaths: boolean;
  /** Facultatif : le réglage utilisateur sert de défaut côté serveur. */
  sampleLimit?: number;
}

export interface OperationListQuery {
  type?: OperationType;
  status?: OperationStatus;
  limit?: number;
  offset?: number;
}

const enc = encodeURIComponent;

function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export const operationsApi = {
  list(q: OperationListQuery = {}, opts?: RequestOptions) {
    return api.get<OperationListResult>(
      `/api/operations${qs({ type: q.type, status: q.status, limit: q.limit, offset: q.offset })}`,
      opts,
    );
  },
  detail(id: string, opts?: RequestOptions) {
    return api.get<OperationDetail>(`/api/operations/${enc(id)}`, opts);
  },
  logs(id: string, q: { afterId?: number; limit?: number; level?: LogLevel } = {}, opts?: RequestOptions) {
    return api.get<LogsPage>(`/api/operations/${enc(id)}/logs${qs({ afterId: q.afterId, limit: q.limit, level: q.level })}`, opts);
  },
  cancel(id: string, opts?: RequestOptions) {
    return api.post<{ operation: OperationView }>(`/api/operations/${enc(id)}/cancel`, {}, opts);
  },
};

export const migrationsApi = {
  dryRun(plan: MigrationPlanBody, opts?: RequestOptions) {
    return api.post<MigrationDryRun>('/api/migrations/dry-run', plan, opts);
  },
  start(body: StartWithDryRunBody, opts: RequestOptions & { idempotencyKey: string }) {
    return api.post<StartResult>('/api/migrations', body, opts);
  },
};

export const backupsApi = {
  list(q: { connectionId?: string; origin?: BackupDTO['origin']; limit?: number } = {}, opts?: RequestOptions) {
    return api.get<BackupDTO[]>(`/api/backups${qs({ connectionId: q.connectionId, origin: q.origin, limit: q.limit })}`, opts);
  },
  detail(id: string, opts?: RequestOptions) {
    return api.get<BackupDetail>(`/api/backups/${enc(id)}`, opts);
  },
  create(body: BackupBody, opts: RequestOptions & { idempotencyKey: string }) {
    return api.post<StartResult>('/api/backups', body, opts);
  },
  verify(id: string, opts?: RequestOptions) {
    return api.post<VerifyResult>(`/api/backups/${enc(id)}/verify`, {}, opts);
  },
  remove(id: string, confirmation: string, opts?: RequestOptions) {
    return api.del<DeleteResult>(`/api/backups/${enc(id)}`, { confirmation }, opts);
  },
  downloadTicket(id: string, opts?: RequestOptions) {
    return api.post<DownloadTicket>(`/api/backups/${enc(id)}/download-ticket`, {}, opts);
  },
};

export const restoresApi = {
  dryRun(body: RestoreBody, opts?: RequestOptions) {
    return api.post<RestoreDryRunReport>('/api/restores/dry-run', body, opts);
  },
  start(body: StartWithDryRunBody, opts: RequestOptions & { idempotencyKey: string }) {
    return api.post<StartResult>('/api/restores', body, opts);
  },
  detail(opId: string, opts?: RequestOptions) {
    return api.get<RestoreDetail>(`/api/restores/${enc(opId)}`, opts);
  },
};

export const compareApi = {
  start(body: CompareBody, opts: RequestOptions & { idempotencyKey: string }) {
    return api.post<StartResult>('/api/compare', body, opts);
  },
};

export const reportsApi = {
  get(id: string, opts?: RequestOptions) {
    return api.get<ReportView>(`/api/reports/${enc(id)}`, opts);
  },
};

export const dashboardApi = {
  stats(probe: boolean, opts?: RequestOptions) {
    return api.get<DashboardStats>(`/api/dashboard/stats${probe ? '?probe=databases' : ''}`, opts);
  },
};
