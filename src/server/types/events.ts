import type { DestinationState, LogLevel, LogSource, Operation, OperationStatus } from './operation';

export type CollectionProgressStatus = 'pending' | 'running' | 'done' | 'failed';

export interface CollectionProgress {
  ns: string;
  docsDone: number;
  docsTotal: number | null;
  status: CollectionProgressStatus;
}

/**
 * Correspondance d'une collection suivie (espace de noms publié dans la progression) vers sa
 * ligne d'historique (`operation_collections`) : espace de noms source, cible, et taille
 * mesurée de la collection (`bytes`, total connu, pas un volume traité). `null` : ignorée.
 */
export type CollectionRecordMapper = (
  c: CollectionProgress,
) => { sourceNs: string; targetNs: string | null; bytes: number | null } | null;

/**
 * Progression réelle. Les valeurs `null` signifient « inconnu » : l'interface affiche
 * alors un état indéterminé, sans jamais interpoler.
 */
export interface ProgressState {
  /** Fraction réelle (0..1) de l'étape en cours, `null` si inconnue. */
  phaseFraction: number | null;
  docsDone: number;
  docsTotal: number | null;
  bytesDone: number;
  bytesTotal: number | null;
  elapsedMs: number;
  /** `null` pendant les 5 premières secondes ou sans donnée de débit. */
  etaMs: number | null;
  collections: CollectionProgress[];
}

export type WarningCode = 'SOURCE_WRITES_DETECTED' | 'PARTIAL_DESTINATION' | (string & {});

/** Corps d'un événement, sans l'enveloppe (opId, seq, ts) ajoutée par le bus. */
export type OperationEventBody =
  | { type: 'snapshot'; operation: Operation; progress: ProgressState }
  | { type: 'phase'; phase: string; index: number; total: number }
  | { type: 'progress'; progress: ProgressState }
  | { type: 'log'; level: LogLevel; source: LogSource; message: string }
  | { type: 'warning'; code: WarningCode; message: string }
  | { type: 'status'; status: OperationStatus; destState: DestinationState }
  | { type: 'heartbeat' };

export type OperationEventType = OperationEventBody['type'];

export type OperationEvent = { opId: string; seq: number; ts: number } & OperationEventBody;

/** Ce que l'on publie sur le bus : le bus attribue `opId`, `seq` et `ts`. */
export type OperationEventInput = OperationEventBody;
