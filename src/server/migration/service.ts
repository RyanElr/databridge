import { serverLockKey } from '../operations/lockKeys';
import { ApiError, ErrorCodes } from '../http/apiErrors';
import { lockKey, type SubmitResult } from '../operations/registry';
import { getRuntime } from '../runtime';
import type { MigrationPlan, Operation, ServerIdentity } from '../types';
import type { MigrationStartInput } from '../validation/migration';
import { createOperationContext } from './context';
import { defaultExecutorDeps, executeMigration, type ExecutorDeps, type ExecutorHooks } from './executor';
import { DRY_RUN_MAX_AGE_MS, computePlanHash, type MigrationDryRun } from './planner';
import { openMigrationSides, runPreflight } from './preflight';

/**
 * Logique des routes `/api/migrations` :
 * - `createDryRun` : contrôle à blanc (lecture seule) enregistré comme rapport `dryrun` ;
 * - `startMigration` : exige `dryRunId` + `planHash` + confirmation (nom exact de la base de
 *   destination), vérifie que le plan n'est pas périmé, prend les verrous
 *   (identité serveur, base) et soumet l'opération au registre (idempotence par clé).
 * Les messages d'erreur sont en anglais (langue de l'interface).
 */

/**
 * Clé de serveur des verrous : fonction unique de `operations/lockKeys.ts`, partagée par
 * toutes les opérations pour que leurs verrous se rencontrent.
 */
export { serverLockKey };

export async function createDryRun(plan: MigrationPlan): Promise<MigrationDryRun> {
  const { report } = await runPreflight(plan);
  getRuntime().history().reports.create({
    id: report.id,
    kind: 'dryrun',
    result: report.blocking ? 'blocked' : 'ready',
    planHash: report.planHash,
    report,
    createdAt: report.createdAt,
  });
  return report;
}

export interface StartMigrationResult {
  opId: string;
  created: boolean;
  operation: Operation;
}

function stripStored(op: Operation & { params?: unknown; docsDone?: unknown; bytesDone?: unknown }): Operation {
  const { params: _p, docsDone: _d, bytesDone: _b, ...rest } = op;
  return rest;
}

/** Charge et valide le contrôle à blanc désigné par la demande. */
export function loadDryRunForStart(input: MigrationStartInput, now: Date = new Date()): MigrationDryRun {
  const stored = getRuntime().history().reports.getParsed<MigrationDryRun>(input.dryRunId);
  if (!stored || stored.meta.kind !== 'dryrun' || !stored.report?.plan) {
    throw new ApiError(404, 'DRY_RUN_NOT_FOUND', 'Simulation introuvable. Lancer d’abord une simulation.');
  }
  const dryRun = stored.report;
  if (dryRun.planHash !== input.planHash) {
    throw new ApiError(409, 'PLAN_HASH_MISMATCH', 'L’empreinte du plan ne correspond pas à cette simulation. Lancer une nouvelle simulation.');
  }
  if (input.confirmation !== dryRun.plan.destination.db) {
    throw new ApiError(422, 'CONFIRMATION_MISMATCH', 'La confirmation doit être le nom exact de la base de destination.');
  }
  if (dryRun.blocking) {
    throw new ApiError(409, 'DRY_RUN_BLOCKING', 'Cette simulation comporte des contrôles échoués : la migration ne peut pas démarrer.');
  }
  const age = now.getTime() - Date.parse(dryRun.createdAt);
  if (!Number.isFinite(age) || age > DRY_RUN_MAX_AGE_MS) {
    throw new ApiError(409, 'DRY_RUN_EXPIRED', 'Cette simulation est trop ancienne. Lancer une nouvelle simulation.');
  }
  return dryRun;
}

export interface StartOptions {
  /** Tests : crochets d'exécution (étapes, lancement des outils). */
  hooks?: ExecutorHooks;
  /** Tests : dépendances de l'exécuteur. */
  deps?: ExecutorDeps;
}

export async function startMigration(
  input: MigrationStartInput,
  idempotencyKey: string,
  opts: StartOptions = {},
): Promise<StartMigrationResult> {
  const runtime = getRuntime();
  const history = runtime.history();
  const registry = runtime.registry();

  // Idempotence rapide (avant toute connexion) : même clé → même opération, si même demande.
  const existing = history.operations.getByIdempotencyKey(idempotencyKey);
  if (existing) {
    if (existing.type !== 'migration' || existing.params.dryRunId !== input.dryRunId || existing.params.planHash !== input.planHash) {
      throw new ApiError(409, ErrorCodes.IDEMPOTENCY_CONFLICT, 'Cette clé d’idempotence a déjà servi pour une autre requête.');
    }
    const live = registry.get(existing.id);
    return { opId: existing.id, created: false, operation: live ?? stripStored(existing) };
  }

  const dryRun = loadDryRunForStart(input);
  const plan = dryRun.plan;
  const deps = opts.deps ?? defaultExecutorDeps(opts.hooks);

  // Plan périmé : profils de connexion modifiés depuis le contrôle à blanc.
  const srcProfile = deps.loadProfile(plan.source.connectionId);
  const dstProfile = deps.loadProfile(plan.destination.connectionId);
  if (computePlanHash(plan, srcProfile, dstProfile) !== dryRun.planHash) {
    throw new ApiError(409, 'PLAN_STALE', 'Les connexions ont changé depuis la simulation. Lancer une nouvelle simulation.');
  }

  // Verrous : identité des serveurs (lecture seule : hello).
  const sides = await openMigrationSides(plan, deps);
  let srcIdentity: ServerIdentity | null;
  let dstIdentity: ServerIdentity | null;
  try {
    srcIdentity = sides.source.identity;
    dstIdentity = sides.destination.identity;
    if (!srcIdentity) throw new ApiError(502, 'SOURCE_UNREACHABLE', sides.source.error ?? 'Le serveur source est injoignable.');
    if (!dstIdentity) {
      throw new ApiError(502, 'DESTINATION_UNREACHABLE', sides.destination.error ?? 'Le serveur de destination est injoignable.');
    }
  } finally {
    await sides.close();
  }

  let submitted: SubmitResult;
  try {
    submitted = registry.submit({
      type: 'migration',
      idempotencyKey,
      locks: [
        { key: lockKey(serverLockKey(srcIdentity, plan.source.connectionId), plan.source.db), mode: 'shared' },
        { key: lockKey(serverLockKey(dstIdentity, plan.destination.connectionId), plan.destination.db), mode: 'exclusive' },
      ],
      sourceRef: {
        connectionId: plan.source.connectionId,
        db: plan.source.db,
        ...(plan.source.collections ? { collections: plan.source.collections } : {}),
      },
      destRef: { connectionId: plan.destination.connectionId, db: plan.destination.db },
      params: {
        dryRunId: dryRun.id,
        planHash: dryRun.planHash,
        verify: plan.verify,
        ...(plan.hashSource === true ? { hashSource: true } : {}),
      },
      run: async (handle) => {
        const ctx = createOperationContext(handle, 'migration', { logs: history.logs, operations: history.operations });
        await executeMigration(plan, ctx, { dryRun }, deps);
      },
    });
  } catch (err) {
    if (err instanceof ApiError && err.code === ErrorCodes.RESOURCE_LOCKED) {
      throw new ApiError(409, ErrorCodes.RESOURCE_LOCKED, 'Une autre opération utilise déjà l’une de ces bases.', err.details);
    }
    if (err instanceof ApiError && err.code === ErrorCodes.IDEMPOTENCY_CONFLICT) {
      throw new ApiError(409, ErrorCodes.IDEMPOTENCY_CONFLICT, 'Cette clé d’idempotence a déjà servi pour une autre requête.');
    }
    throw err;
  }
  if (submitted.created) {
    const meta = history.reports.get(dryRun.id);
    if (meta && meta.opId === null) history.reports.attachToOperation(dryRun.id, submitted.opId);
  }
  return { opId: submitted.opId, created: submitted.created, operation: submitted.operation };
}
