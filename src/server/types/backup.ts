import type { ToolTuning } from './operation';
import type { CompareLevel } from './reports';

export type BackupOrigin = 'backup' | 'migration' | 'import';
export type BackupStatus = 'ok' | 'corrupted' | 'missing';

export interface BackupRecord {
  id: string;
  opId?: string;
  connectionId?: string;
  db: string;
  collections: string[] | 'all';
  filePath: string;
  sizeBytes: number;
  sha256: string;
  gzip: true;
  createdAt: string;
  durationMs: number;
  origin: BackupOrigin;
  toolVersion: string;
  serverVersion?: string;
  status: BackupStatus;
}

/** Sauvegarde d'une base (ou d'une sélection de collections) vers une archive gzip. */
export interface BackupRequest {
  connectionId: string;
  db: string;
  collections: string[] | 'all';
  tuning: Pick<ToolTuning, 'readPreference' | 'numParallelCollections'>;
}

/**
 * Contrôle à blanc accepté par l'utilisateur, que l'exécution d'une restauration doit
 * retrouver à l'identique (sinon refus, rien n'est écrit).
 */
export interface RestoreExpectation {
  planHash: string;
  /** SHA-256 de l'archive constaté au contrôle à blanc. */
  backupSha256: string;
}

/** Restauration d'une archive vers une NOUVELLE base (vide), mêmes règles que la migration. */
export interface RestoreRequest {
  backupId: string;
  /** Nom de la base telle qu'elle figure dans l'archive (`--nsFrom`). */
  archiveDb: string;
  destination: { connectionId: string; db: string };
  collections: string[] | 'all';
  verify: CompareLevel;
  tuning: Pick<ToolTuning, 'numInsertionWorkersPerCollection'>;
}
