import { createHash } from 'node:crypto';
import type { ConnectionProfile, DryRunReport, MigrationPlan, ToolTuning } from '../types';

/**
 * Plan de migration : normalisation et empreinte (`planHash`).
 *
 * L'empreinte couvre le plan normalisé ET les champs de connexion qui déterminent le serveur
 * et le compte réellement utilisés (schéma, hôtes, utilisateur, authSource, mécanisme, TLS,
 * options). Elle est stable (ordre des clés et des collections sans effet) et change dès
 * qu'un de ces éléments change : un contrôle à blanc devient alors « périmé ».
 * Les noms d'affichage et les dates de test des profils n'entrent pas dans l'empreinte.
 * Aucun secret n'entre dans l'empreinte.
 */

export const PLAN_HASH_VERSION = 1;
/** Durée de validité d'un contrôle à blanc pour lancer une migration. */
export const DRY_RUN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Contrôle à blanc enregistré : le rapport et le plan qu'il couvre. */
export type MigrationDryRun = DryRunReport & { plan: MigrationPlan };

/** Plan normalisé : collections triées (absentes = toutes), réglages sans valeur indéfinie. */
export function normalizePlan(plan: MigrationPlan): MigrationPlan {
  const tuning: ToolTuning = {};
  if (plan.tuning.readPreference !== undefined) tuning.readPreference = plan.tuning.readPreference;
  if (plan.tuning.numParallelCollections !== undefined) tuning.numParallelCollections = plan.tuning.numParallelCollections;
  if (plan.tuning.numInsertionWorkersPerCollection !== undefined) {
    tuning.numInsertionWorkersPerCollection = plan.tuning.numInsertionWorkersPerCollection;
  }
  const collections = plan.source.collections ? [...new Set(plan.source.collections)].sort() : undefined;
  return {
    source: {
      connectionId: plan.source.connectionId,
      db: plan.source.db,
      ...(collections ? { collections } : {}),
    },
    destination: { connectionId: plan.destination.connectionId, db: plan.destination.db },
    verify: plan.verify,
    tuning,
    // Absent quand désactivé : les empreintes des plans existants restent inchangées.
    ...(plan.hashSource === true ? { hashSource: true } : {}),
  };
}

/** Champs d'un profil qui désignent le serveur et le compte. */
export function connectionFingerprintFields(p: ConnectionProfile): Record<string, unknown> {
  return {
    id: p.id,
    engine: p.engine,
    scheme: p.scheme,
    hosts: [...p.hosts],
    username: p.username ?? null,
    authSource: p.authSource ?? null,
    authMechanism: p.authMechanism ?? null,
    tls: { enabled: p.tls.enabled, caFile: p.tls.caFile ?? null },
    options: p.options,
  };
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortKeysDeep((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/** Empreinte SHA-256 (hexadécimal) du plan et des connexions utilisées. */
export function computePlanHash(
  plan: MigrationPlan,
  source: ConnectionProfile,
  destination: ConnectionProfile,
): string {
  const payload = {
    v: PLAN_HASH_VERSION,
    kind: 'migration',
    plan: normalizePlan(plan),
    sourceConnection: connectionFingerprintFields(source),
    destinationConnection: connectionFingerprintFields(destination),
  };
  return createHash('sha256').update(JSON.stringify(sortKeysDeep(payload))).digest('hex');
}

/** Collections sélectionnées (`null` : toute la base). */
export function selectedCollections(plan: MigrationPlan): string[] | null {
  return plan.source.collections && plan.source.collections.length > 0 ? [...plan.source.collections].sort() : null;
}
