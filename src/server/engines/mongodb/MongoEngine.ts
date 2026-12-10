import { defaultExecutorDeps, executeMigration } from '../../migration/executor';
import { runPreflight } from '../../migration/preflight';
import type {
  BackupProvider,
  CompareProvider,
  ConnectionProfile,
  ConnectionSecret,
  DatabaseEngine,
  EngineCapabilities,
  EngineSession,
  MigrationProvider,
} from '../../types';
import { openMongoSession } from './session';

/**
 * Implémentation MongoDB de `DatabaseEngine` (cf. ARCHITECTURE C).
 * - `open` : session en lecture seule (client du pool) ;
 * - `migration` : contrôle à blanc et exécution (`src/server/migration/**`) ;
 * - `backup` : sauvegarde et restauration (`src/server/backup/**`) ;
 * - `compare` : comparaison (`src/server/compare/**`).
 * Tous les fournisseurs sont des exécuteurs appelés DANS une opération du registre
 * (cf. `DatabaseEngine` dans `types/engine.ts`).
 */

const capabilities: EngineCapabilities = Object.freeze({
  nativeDump: true,
  namespaceRename: true,
  serverHash: true,
  changeStreams: true,
});

const migration: MigrationProvider = {
  async preflight(plan) {
    return (await runPreflight(plan)).report;
  },
  execute(plan, ctx) {
    return executeMigration(plan, ctx, {}, defaultExecutorDeps());
  },
};

/**
 * Sauvegarde / restauration : exécuteurs du module `src/server/backup/**` (import dynamique :
 * évite le cycle moteur → sauvegarde → registre des moteurs). Les services de ce module
 * (`startBackup`, `startRestore`) soumettent l'opération au registre puis appellent ces
 * mêmes fournisseurs via `getEngine(profil.engine)`.
 */
const backup: BackupProvider = {
  async dump(r, ctx) {
    const { executeBackup } = await import('../../backup/backupService');
    return executeBackup(r, ctx);
  },
  async restore(r, ctx, expect) {
    const { executeRestore } = await import('../../backup/restoreService');
    return executeRestore(r, ctx, expect);
  },
};

/**
 * Comparaison : délégation à `runComparison` (src/server/compare/engine.ts, lecture seule).
 * Sessions ouvertes sur les connexions enregistrées, puis toujours rendues.
 */
const compare: CompareProvider = {
  async compare(r, ctx) {
    const [{ runComparison }, { withConnectionSession }, { getRuntime }] = await Promise.all([
      import('../../compare/engine'),
      import('../registry'),
      import('../../runtime'),
    ]);
    return withConnectionSession(r.a.connectionId, (sa) =>
      withConnectionSession(r.b.connectionId, (sb) =>
        runComparison(
          {
            a: { client: sa.client, db: r.a.db, ...(r.a.collections ? { collections: r.a.collections } : {}) },
            b: { client: sb.client, db: r.b.db, ...(r.b.collections ? { collections: r.b.collections } : {}) },
            level: r.level,
            fieldPaths: r.fieldPaths,
            sampleLimit: r.sampleLimit,
            readPreference: getRuntime().settings().readPreference,
            opId: ctx.opId,
            refs: { a: r.a, b: r.b },
          },
          {
            signal: ctx.signal,
            log: (level, message) => ctx.log(level, 'app', message),
          },
        ),
      ),
    );
  },
};

export const mongoEngine: DatabaseEngine = {
  kind: 'mongodb',
  capabilities,
  open(profile: ConnectionProfile, secret: ConnectionSecret | null): Promise<EngineSession> {
    return openMongoSession(profile, secret);
  },
  migration,
  backup,
  compare,
};
