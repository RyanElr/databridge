/**
 * Construction du plan de migration envoyé au contrôle à blanc (logique pure, testable).
 * Le plan est conforme à `migrationPlanSchema` : collections omises quand tout est
 * sélectionné, réglages absents quand ils restent « par défaut ».
 */
import type { MigrationPlanBody } from '@/lib/client/operations';
import type { CompareLevel, ReadPreferenceMode } from '@/server/types';

export interface TuningForm {
  readPreference: 'default' | ReadPreferenceMode;
  numParallelCollections: string;
  numInsertionWorkersPerCollection: string;
}

/** Entier 1..16, `undefined` si vide, `null` si invalide. */
export function parseWorkers(value: string): number | undefined | null {
  if (value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 16 ? n : null;
}

export function tuningValid(t: TuningForm): boolean {
  return parseWorkers(t.numParallelCollections) !== null && parseWorkers(t.numInsertionWorkersPerCollection) !== null;
}

export function buildMigrationPlan(input: {
  sourceConn: string;
  sourceDb: string;
  destConn: string;
  destDb: string;
  selected: string[];
  allSelected: boolean;
  verify: CompareLevel;
  tuning: TuningForm;
  /** `dbHash` sur la source : envoyé seulement s'il est activé (absent = désactivé). */
  hashSource?: boolean;
}): MigrationPlanBody | null {
  if (!tuningValid(input.tuning) || input.selected.length === 0) return null;
  const npc = parseWorkers(input.tuning.numParallelCollections);
  const niw = parseWorkers(input.tuning.numInsertionWorkersPerCollection);
  return {
    source: {
      connectionId: input.sourceConn,
      db: input.sourceDb,
      ...(input.allSelected ? {} : { collections: [...input.selected].sort() }),
    },
    destination: { connectionId: input.destConn, db: input.destDb },
    verify: input.verify,
    tuning: {
      ...(input.tuning.readPreference !== 'default' ? { readPreference: input.tuning.readPreference } : {}),
      ...(typeof npc === 'number' ? { numParallelCollections: npc } : {}),
      ...(typeof niw === 'number' ? { numInsertionWorkersPerCollection: niw } : {}),
    },
    ...(input.hashSource === true ? { hashSource: true } : {}),
  };
}

/** Clé stable d'un plan : un contrôle à blanc n'est valable que pour le plan exact qu'il a vérifié. */
export function planKey(plan: MigrationPlanBody): string {
  return JSON.stringify([
    plan.source.connectionId,
    plan.source.db,
    plan.source.collections ?? null,
    plan.destination.connectionId,
    plan.destination.db,
    plan.verify,
    plan.tuning.readPreference ?? null,
    plan.tuning.numParallelCollections ?? null,
    plan.tuning.numInsertionWorkersPerCollection ?? null,
    plan.hashSource === true,
  ]);
}
