import type { DbRef } from './operation';

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skipped';
export type CheckResult = { id: string; label: string; status: CheckStatus; detail: string };

export interface DryRunCollection {
  /** Espace de noms source `db.collection`. */
  source: string;
  /** Espace de noms cible `db.collection`. */
  target: string;
  count: number;
  dataSize: number;
  indexes: number;
  type: string;
}

/**
 * Convention UNIQUE de l'API pour un espace disque libre non mesuré (contrôles à blanc de
 * migration et de restauration) : -1, jamais 0 (qui serait une mesure). L'interface affiche « — ».
 */
export const UNKNOWN_FREE_DISK = -1;

export interface DryRunReport {
  id: string;
  planHash: string;
  checks: CheckResult[];
  /** Vrai si au moins un contrôle est en `fail`. */
  blocking: boolean;
  collections: DryRunCollection[];
  estimatedBytes: number;
  /** Espace libre du dossier des sauvegardes ; `UNKNOWN_FREE_DISK` (-1) s'il n'a pas pu être mesuré. */
  freeDiskBytes: number;
  sourceVersion: string;
  destVersion: string;
  toolsVersion: string;
  createdAt: string;
}

export interface VerificationReport {
  opId: string;
  result: 'passed' | 'failed' | 'not_run';
  checks: CheckResult[];
  sourceUnchanged: 'yes' | 'changed' | 'unknown';
  deep?: CompareReport;
}

export type CompareLevel = 'quick' | 'hash' | 'deep';

export interface IndexDiff {
  onlyA: string[];
  onlyB: string[];
  different: string[];
}

export type CompareSampleKind = 'missingInA' | 'missingInB' | 'different';

export interface CompareSample {
  /** `_id` en EJSON canonique. Jamais de valeur de document. */
  _idEJSON: string;
  kind: CompareSampleKind;
  fieldPaths?: string[];
}

export interface CompareCollectionResult {
  name: string;
  presence: 'both' | 'onlyA' | 'onlyB';
  countA?: number;
  countB?: number;
  optionsEqual?: boolean;
  validatorEqual?: boolean;
  indexDiff: IndexDiff;
  hash?: 'equal' | 'different' | 'unavailable';
  missingInB?: number;
  missingInA?: number;
  different?: number;
  samples: CompareSample[];
  /* Ajouts lot 2F (facultatifs, rétrocompatibles). */
  /** Type de la collection (absent si les deux côtés diffèrent). */
  type?: 'collection' | 'view' | 'timeseries';
  /** Moyen par lequel le contenu a été vérifié : `none` = non vérifié. */
  contentCheck?: 'hash' | 'deep' | 'none';
  /** `true` contenu prouvé identique, `false` différence prouvée, `null` non vérifié. */
  contentEqual?: boolean | null;
  /** Vrai si des échantillons ont été écartés (limite `sampleLimit` atteinte). */
  samplesTruncated?: boolean;
  /** Remarques lisibles (anglais), sans valeur de document. */
  notes?: string[];
}

export interface CompareReport {
  id: string;
  level: CompareLevel;
  /** `null` : métadonnées identiques mais contenu non vérifié. */
  identical: boolean | null;
  collections: CompareCollectionResult[];
  /* Ajouts lot 2F (facultatifs, rétrocompatibles). */
  opId?: string;
  a?: DbRef;
  b?: DbRef;
  createdAt?: string;
  /** Conclusion lisible (anglais), ex. « Metadata and counts match; content NOT verified. » */
  summary?: string;
  notes?: string[];
}

export interface CompareRequest {
  a: DbRef;
  b: DbRef;
  level: CompareLevel;
  /** Mode approfondi : relever les chemins de champs différents. */
  fieldPaths: boolean;
  /** Nombre maximal d'échantillons conservés (réglage `deepCompareSampleLimit`). */
  sampleLimit: number;
}

export type ReportKind = 'dryrun' | 'verification' | 'compare';

/** Ligne de la table `reports`. */
export interface StoredReport {
  id: string;
  opId: string | null;
  kind: ReportKind;
  result: string | null;
  planHash: string | null;
  json: string;
  createdAt: string;
}
