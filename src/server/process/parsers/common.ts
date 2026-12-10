import type { LogLevel } from '../../types';

/**
 * Types communs aux parseurs de stderr de mongodump / mongorestore.
 * Les parseurs reçoivent des lignes DÉJÀ passées par `redact()`.
 * Une ligne non reconnue donne `{ kind: 'log' }` : elle est journalisée sans effet
 * sur la progression (jamais d'interpolation).
 */

export type ParsedToolLine =
  /** Début de copie d'une collection (dump : `writing`, restore : `restoring … from`). */
  | { kind: 'collectionStart'; ns: string }
  /** Collection repérée dans l'archive (restore : `reading metadata for`). */
  | { kind: 'collectionSeen'; ns: string }
  /** Progression en documents (dump, barre `[###..]  ns  n/total  (p%)`). */
  | { kind: 'docsProgress'; ns: string; docsDone: number; docsTotal: number; percent: number }
  /** Progression en octets lus dans l'archive (restore : `ns  133MB`, total inconnu). */
  | { kind: 'bytesProgress'; ns: string; bytesDone: number; bytesTotal: number | null }
  /** Fin d'une collection. `failures` absent pour le dump. */
  | { kind: 'collectionDone'; ns: string; docs: number; failures?: number }
  /** Restauration des index d'une collection (`hasIndexes=false` : aucun index à restaurer). */
  | { kind: 'indexes'; ns: string; hasIndexes: boolean }
  /** Bilan final de mongorestore. */
  | { kind: 'summary'; restored: number; failed: number }
  /** Écriture dans une collection existante (ne devrait jamais arriver : destination vide). */
  | { kind: 'existingCollection'; ns: string }
  /** Lecture interrompue sur une collection après un signal. */
  | { kind: 'terminated'; ns: string }
  /** Signal reçu par l'outil. */
  | { kind: 'signal'; signal: string }
  /** Erreur fatale (`Failed: …`). */
  | { kind: 'error'; message: string }
  | { kind: 'log' };

export interface ParsedLineResult {
  /** Message sans l'horodatage de l'outil (déjà masqué). */
  message: string;
  level: LogLevel;
  parsed: ParsedToolLine;
}

/** Horodatage en tête de ligne : `2026-12-10T11:27:37.101+0100<TAB>`. */
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+/;

export function stripTimestamp(line: string): string {
  return line.replace(TIMESTAMP_RE, '').replace(/\s+$/, '');
}

const UNIT_POWER: Record<string, number> = { '': 0, K: 1, M: 2, G: 3, T: 4, P: 5 };

/**
 * `133MB` → octets. Les outils utilisent des puissances de 1024 (vérifié : `272MB`
 * affichés pour une collection de 284 948 004 octets = 271,7 Mio).
 */
export function parseByteAmount(text: string): number | null {
  const m = /^([\d]+(?:\.\d+)?)\s?([KMGTP]?)i?B$/i.exec(text.trim());
  if (!m) return null;
  const value = Number.parseFloat(m[1] ?? '');
  const power = UNIT_POWER[(m[2] ?? '').toUpperCase()];
  if (!Number.isFinite(value) || power === undefined) return null;
  return Math.round(value * 1024 ** power);
}

export function toInt(text: string | undefined): number {
  const n = Number.parseInt(text ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// Motifs communs (sortie réelle de mongo-tools 100.16.1). Les espaces de noms sont
// entre accents graves et peuvent contenir espaces, `*`, `"`, `\` : capture gloutonne
// jusqu'au dernier accent grave suivi du texte fixe attendu.
export const FAILED_RE = /^Failed: (.+)$/;
export const SIGNAL_RE = /^signal '([A-Za-z]+)' received; attempting to shut down$/;
