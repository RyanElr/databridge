import type { CollectionRecordMapper, OperationEventInput, ProgressState } from './events';
import type { CompareLevel } from './reports';

export type OperationType = 'migration' | 'backup' | 'restore' | 'compare' | 'import';
export type OperationStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'cancelled'
  | 'failed'
  | 'succeeded'
  | 'interrupted';
export type DestinationState = 'untouched' | 'partial' | 'complete' | 'not_applicable';

/** Statuts définitifs : l'opération ne changera plus. */
export const TERMINAL_STATUSES: readonly OperationStatus[] = [
  'cancelled',
  'failed',
  'succeeded',
  'interrupted',
] as const;

/**
 * Classe de concurrence : `write` écrit dans une base (1 à la fois par défaut),
 * `read` ne fait que lire une base ou un fichier local (2 à la fois par défaut).
 */
export type OperationClass = 'read' | 'write';

export interface OperationError {
  code: string;
  message: string;
}

export interface Operation {
  id: string;
  type: OperationType;
  status: OperationStatus;
  /**
   * Dernière étape réellement atteinte (`queued`, `starting`, puis les noms d'étapes du
   * service). Conservée telle quelle quand l'opération se termine : elle n'est plus remplacée
   * par le statut final (les lignes anciennes peuvent encore contenir ce statut).
   */
  phase: string;
  sourceRef?: DbRef;
  destRef?: DbRef;
  destState: DestinationState;
  idempotencyKey: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  error?: OperationError;
}

export interface DbRef {
  connectionId: string;
  db: string;
  /** Absent : toutes les collections. */
  collections?: string[];
}

/** Réglages des outils transmis via la liste blanche de `argBuilder.ts`. */
export interface ToolTuning {
  readPreference?: ReadPreferenceMode;
  numParallelCollections?: number;
  numInsertionWorkersPerCollection?: number;
}

export type ReadPreferenceMode =
  | 'primary'
  | 'primaryPreferred'
  | 'secondary'
  | 'secondaryPreferred'
  | 'nearest';

/** Plan de migration : base source (éventuellement filtrée) vers une base de destination vide. */
export interface MigrationPlan {
  source: DbRef;
  destination: { connectionId: string; db: string };
  /** Niveau de vérification après transfert (`quick` toujours exécuté). */
  verify: CompareLevel;
  tuning: ToolTuning;
  /**
   * Exécuter `dbHash` sur la SOURCE pour ses empreintes S0 / S1 (contenu inchangé prouvé
   * par hash). Désactivé par défaut (absent = faux) : `dbHash` prend un verrou partagé sur la
   * base pendant son calcul et peut bloquer brièvement les écritures de la source.
   */
  hashSource?: boolean;
}

/** Niveau de journal d'une opération. */
export type LogLevel = 'info' | 'warn' | 'error';
export type LogSource = 'app' | 'mongodump' | 'mongorestore';

/**
 * Contexte fourni à un fournisseur (migration, sauvegarde…) pendant l'exécution.
 * Toutes les sorties passent par `redact()` avant stockage ou diffusion.
 */
export interface OperationContext {
  readonly opId: string;
  readonly type: OperationType;
  /** Déclenché à l'annulation. */
  readonly signal: AbortSignal;
  /** Dossier temporaire privé `<dataDir>/tmp/<opId>/` (0700), supprimé en fin d'opération. */
  readonly tmpDir: string;
  log(level: LogLevel, source: LogSource, message: string): void;
  warn(code: string, message: string): void;
  /** Étape i/N (index à partir de 0). */
  phase(name: string, index: number, total: number): void;
  /** Publie une progression mesurée (jamais interpolée). */
  progress(state: ProgressState): void;
  setDestState(state: DestinationState): void;
  /** Lève une `OperationCancelledError` si l'annulation est demandée. */
  throwIfCancelled(): void;
  /** Publie un événement brut (rarement utile : préférer les méthodes ci-dessus). */
  emit(event: OperationEventInput): void;
  /**
   * Facultatif : les collections de la progression sont aussi persistées (périodiquement et
   * par `persistProgress`) selon cette correspondance ; `null` pour arrêter.
   */
  recordCollections?(mapper: CollectionRecordMapper | null): void;
  /**
   * Facultatif : persiste immédiatement la dernière progression publiée (compteurs et
   * collections), quel que soit le statut final. Ne lève jamais.
   */
  persistProgress?(): void;
}
