import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildMigrationPlan, parseWorkers, planKey, tuningValid, type TuningForm } from '@/components/migrations/plan';
import {
  BACKUP_PHASES,
  collectionStatusView,
  collectionsLabel,
  displayedBytes,
  displayedEtaMs,
  sourceNotice,
  comparePhases,
  countChecks,
  destinationDbNameError,
  elapsedMs,
  IMPORT_PHASES,
  isActive,
  isTerminal,
  MIGRATION_PHASES,
  phaseLabel,
  phasesFor,
  RESTORE_PHASES,
  stepStates,
} from '@/lib/client/operationModel';
import { mergeLogs } from '@/lib/client/useOperationLogs';
import { initialOperationEventsState, operationEventsReducer } from '@/lib/client/useOperationEvents';
import { fileNameFromDisposition } from '@/lib/client/transfer';
import { formatEta } from '@/lib/client/format';
import type { OperationEvent, ProgressState, VerificationReport } from '@/server/types';
import { MIGRATION_PHASES as SERVER_MIGRATION_PHASES } from '@/server/migration/executor';
import { TERMINAL_STATUSES } from '@/server/types';
import { migrationPlanSchema } from '@/server/validation/migration';
import { checkDbName } from '@/server/validation/names';

const root = path.resolve(__dirname, '../..');
function serverPhases(file: string): string[] {
  const src = fs.readFileSync(path.join(root, file), 'utf8');
  const m = /const PHASES = \[([^\]]+)\] as const/.exec(src);
  if (!m?.[1]) throw new Error(`PHASES introuvable dans ${file}`);
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1] as string);
}

describe('ui : étapes réelles alignées sur le serveur', () => {
  it('migration, sauvegarde, restauration, import', () => {
    expect([...MIGRATION_PHASES]).toEqual([...SERVER_MIGRATION_PHASES]);
    expect([...BACKUP_PHASES]).toEqual(serverPhases('src/server/backup/backupService.ts'));
    expect([...RESTORE_PHASES]).toEqual(serverPhases('src/server/backup/restoreService.ts'));
    expect([...IMPORT_PHASES]).toEqual(serverPhases('src/server/backup/importService.ts'));
  });

  it('comparaison selon le niveau', () => {
    expect(comparePhases('quick')).toEqual(['metadata']);
    expect(comparePhases('hash')).toEqual(['metadata', 'hash', 'deep']);
    expect(comparePhases('deep')).toEqual(['metadata', 'deep']);
    expect(phasesFor('compare', { level: 'deep' })).toEqual(['metadata', 'deep']);
    expect(phasesFor('compare', {})).toEqual(['metadata']);
  });

  it('statuts terminaux identiques', () => {
    for (const s of TERMINAL_STATUSES) expect(isTerminal(s)).toBe(true);
    expect(isActive('running')).toBe(true);
    expect(isActive('cancelling')).toBe(true);
    expect(isTerminal(null)).toBe(false);
  });

  it('libellés lisibles, repli sur le nom brut', () => {
    expect(phaseLabel('migration', 'dump')).toMatch(/mongodump/);
    expect(phaseLabel('migration', 'inconnu')).toBe('inconnu');
  });
});

describe('ui : état des étapes, jamais deviné', () => {
  const phases = [...MIGRATION_PHASES];
  it('en cours : faites / active / à venir', () => {
    const s = stepStates({ type: 'migration', phases, status: 'running', livePhase: { name: 'dump', index: 2, total: 6 }, storedPhase: 'dump' });
    expect(s.map((x) => x.state)).toEqual(['done', 'done', 'active', 'pending', 'pending', 'pending']);
  });
  it('échec vu en direct : étape en échec, suivantes non exécutées', () => {
    const s = stepStates({ type: 'migration', phases, status: 'failed', livePhase: { name: 'restore', index: 4, total: 6 }, storedPhase: 'failed' });
    expect(s.map((x) => x.state)).toEqual(['done', 'done', 'done', 'done', 'failed', 'skipped']);
  });
  it('échec relu après rechargement : étape inconnue (pas inventée)', () => {
    const s = stepStates({ type: 'migration', phases, status: 'failed', livePhase: null, storedPhase: 'failed' });
    expect(s.every((x) => x.state === 'unknown')).toBe(true);
  });
  it('succès : toutes faites ; étape non nécessaire signalée non exécutée', () => {
    const all = stepStates({ type: 'migration', phases, status: 'succeeded', livePhase: null, storedPhase: 'succeeded' });
    expect(all.every((x) => x.state === 'done')).toBe(true);
    const cmp = stepStates({ type: 'compare', phases: comparePhases('hash'), status: 'succeeded', livePhase: { name: 'hash', index: 1, total: 3 }, storedPhase: 'succeeded' });
    expect(cmp.map((x) => x.state)).toEqual(['done', 'done', 'skipped']);
  });
  it('annulation en cours puis annulée', () => {
    const live = { name: 'restore', index: 4, total: 6 };
    expect(stepStates({ type: 'migration', phases, status: 'cancelling', livePhase: live, storedPhase: 'restore' })[4]?.state).toBe('active');
    expect(stepStates({ type: 'migration', phases, status: 'cancelled', livePhase: live, storedPhase: 'cancelled' })[4]?.state).toBe('cancelled');
  });
  it('arrêt relu après rechargement : étape conservée dans operation.phase (faites cochées, arrêt marqué)', () => {
    const cancelled = stepStates({ type: 'migration', phases, status: 'cancelled', livePhase: null, storedPhase: 'restore' });
    expect(cancelled.map((x) => x.state)).toEqual(['done', 'done', 'done', 'done', 'cancelled', 'skipped']);
    const failed = stepStates({ type: 'restore', phases: [...RESTORE_PHASES], status: 'failed', livePhase: null, storedPhase: 'restoring' });
    expect(failed.map((x) => x.state)).toEqual(['done', 'done', 'failed', 'skipped']);
    const interrupted = stepStates({ type: 'backup', phases: [...BACKUP_PHASES], status: 'interrupted', livePhase: null, storedPhase: 'dumping' });
    expect(interrupted.map((x) => x.state)).toEqual(['done', 'failed', 'skipped', 'skipped']);
  });
  it('arrêt avant la première étape (queued / starting) : aucune étape exécutée', () => {
    for (const storedPhase of ['queued', 'starting']) {
      const s = stepStates({ type: 'migration', phases, status: 'cancelled', livePhase: null, storedPhase });
      expect(s.every((x) => x.state === 'skipped')).toBe(true);
    }
  });
  it('en file : tout en attente', () => {
    expect(stepStates({ type: 'backup', phases: [...BACKUP_PHASES], status: 'queued', livePhase: null, storedPhase: 'queued' }).every((x) => x.state === 'pending')).toBe(true);
  });
});

describe('ui : temps écoulé réel', () => {
  it('durée finale prioritaire, sinon horloge depuis le démarrage, sinon inconnue', () => {
    expect(elapsedMs({ status: 'succeeded', durationMs: 1234, startedAt: '2026-01-01T00:00:00Z' }, 0)).toBe(1234);
    const start = Date.parse('2026-01-01T00:00:00Z');
    expect(elapsedMs({ status: 'running', startedAt: '2026-01-01T00:00:00Z' }, start + 5000)).toBe(5000);
    expect(elapsedMs({ status: 'queued' }, start)).toBeNull();
    expect(elapsedMs({ status: 'failed', startedAt: '2026-01-01T00:00:00Z' }, start + 5000)).toBeNull();
  });
});

describe('ui : nom de base de destination (miroir du serveur)', () => {
  const samples = ['ok_name', 'dbx_test_1', '', 'a.b', 'a b', 'a$b', 'a/b', 'a*b', 'a:b', 'a|b', 'a?b', 'a"b', 'admin', 'LOCAL', 'config', 'x'.repeat(63), 'x'.repeat(64), 'é'.repeat(32), 'tab\tname', 'ünï-cødé'];
  it('accepte et refuse exactement comme checkDbName(destination)', () => {
    for (const name of samples) {
      expect(destinationDbNameError(name) === null, name).toBe(checkDbName(name, 'destination').ok);
    }
  });
  it('messages en français', () => {
    expect(destinationDbNameError('a b')).toMatch(/espace/);
    expect(destinationDbNameError('admin')).toMatch(/base système/);
  });
});

describe('ui : plan de migration conforme au schéma serveur', () => {
  const tuning: TuningForm = { readPreference: 'default', numParallelCollections: '', numInsertionWorkersPerCollection: '' };
  const base = {
    sourceConn: 'conn_source_1',
    sourceDb: 'dbx_test_src',
    destConn: 'conn_dest_123',
    destDb: 'dbx_test_dst',
    selected: ['b', 'a'],
    allSelected: true,
    verify: 'hash' as const,
    tuning,
  };

  it('toutes les collections : liste omise, réglages par défaut absents', () => {
    const plan = buildMigrationPlan(base);
    expect(plan).toEqual({
      source: { connectionId: 'conn_source_1', db: 'dbx_test_src' },
      destination: { connectionId: 'conn_dest_123', db: 'dbx_test_dst' },
      verify: 'hash',
      tuning: {},
    });
    expect(migrationPlanSchema.safeParse(plan).success).toBe(true);
  });

  it('sélection triée et réglages explicites', () => {
    const plan = buildMigrationPlan({
      ...base,
      allSelected: false,
      tuning: { readPreference: 'secondary', numParallelCollections: '4', numInsertionWorkersPerCollection: '2' },
    });
    expect(plan?.source.collections).toEqual(['a', 'b']);
    expect(plan?.tuning).toEqual({ readPreference: 'secondary', numParallelCollections: 4, numInsertionWorkersPerCollection: 2 });
    expect(migrationPlanSchema.safeParse(plan).success).toBe(true);
  });

  it('réglage invalide ou sélection vide : pas de plan', () => {
    expect(buildMigrationPlan({ ...base, tuning: { ...tuning, numParallelCollections: '17' } })).toBeNull();
    expect(buildMigrationPlan({ ...base, selected: [] })).toBeNull();
    expect(parseWorkers('')).toBeUndefined();
    expect(parseWorkers('0')).toBeNull();
    expect(parseWorkers('2.5')).toBeNull();
    expect(tuningValid({ ...tuning, numInsertionWorkersPerCollection: '16' })).toBe(true);
  });

  it('clé de plan : un contrôle à blanc ne vaut que pour son plan', () => {
    const a = buildMigrationPlan(base);
    const b = buildMigrationPlan({ ...base, verify: 'deep' });
    expect(a && b && planKey(a) !== planKey(b)).toBe(true);
    expect(a && planKey(a) === planKey(buildMigrationPlan(base) ?? a)).toBe(true);
  });
});

describe('ui : journal fusionné sans doublon', () => {
  it('lignes enregistrées + direct, dédoublonnées et ordonnées', () => {
    const stored = [
      { id: 1, ts: 10, level: 'info' as const, source: 'app' as const, message: 'a' },
      { id: 2, ts: 20, level: 'warn' as const, source: 'app' as const, message: 'b' },
    ];
    const live = [
      { seq: 5, ts: 20, level: 'warn' as const, source: 'app' as const, message: 'b' },
      { seq: 6, ts: 15, level: 'info' as const, source: 'mongodump' as const, message: 'c' },
    ];
    expect(mergeLogs(stored, live).map((l) => l.message)).toEqual(['a', 'c', 'b']);
    expect(mergeLogs(stored, []).length).toBe(2);
  });
  it('même ligne horodatée différemment par le flux : un seul exemplaire', () => {
    const stored = [{ id: 1, ts: 1000, level: 'info' as const, source: 'mongorestore' as const, message: 'x' }];
    const live = [
      { seq: 1, ts: 1003, level: 'info' as const, source: 'mongorestore' as const, message: 'x' },
      { seq: 2, ts: 9000, level: 'info' as const, source: 'mongorestore' as const, message: 'x' },
    ];
    expect(mergeLogs(stored, live).map((l) => l.ts)).toEqual([1000, 9000]);
  });
});

describe('ui : divers', () => {
  it('nom de fichier exporté', () => {
    expect(fileNameFromDisposition('attachment; filename="databridge-compare-abc.md"', 'x')).toBe('databridge-compare-abc.md');
    expect(fileNameFromDisposition('attachment; filename="../../etc/passwd"', 'fallback.json')).toBe('fallback.json');
    expect(fileNameFromDisposition(null, 'f.csv')).toBe('f.csv');
  });
  it('décompte des contrôles et libellé de sélection', () => {
    expect(countChecks([{ id: 'a', label: 'A', status: 'pass', detail: '' }, { id: 'b', label: 'B', status: 'fail', detail: '' }])).toEqual({ pass: 1, warn: 0, fail: 1, skipped: 0 });
    expect(collectionsLabel('all')).toBe('Toutes les collections');
    expect(collectionsLabel(['x'])).toBe('1 collection');
    expect(collectionsLabel(['x', 'y'])).toBe('2 collections');
    expect(collectionsLabel(undefined)).toBe('Toutes les collections');
  });
});

describe('ui : opération introuvable décidée sur le statut 404, pas sur un texte', () => {
  it('l’action notFound positionne un indicateur dédié', () => {
    const s = operationEventsReducer(initialOperationEventsState, { type: 'notFound' });
    expect(s.notFound).toBe(true);
    expect(s.connected).toBe(false);
    // Une erreur de flux ordinaire n'est pas un « introuvable », même avec le même texte.
    const other = operationEventsReducer(initialOperationEventsState, { type: 'error', message: 'Operation not found.' });
    expect(other.notFound).toBe(false);
  });
  it('OperationProgress ne compare plus le texte du message', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/components/operations/OperationProgress.tsx'), 'utf8');
    expect(src).not.toMatch(/=== 'Operation not found\.'/);
    expect(src).toMatch(/events\.notFound/);
  });
});

describe('collections : statut affiché selon l’état final de l’opération (D4)', () => {
  it('annulation / arrêt : jamais « échouée » en rouge pour la collection en cours', () => {
    expect(collectionStatusView('failed', 'cancelled')).toEqual({ label: 'annulée', tone: 'warning' });
    expect(collectionStatusView('failed', 'interrupted')).toEqual({ label: 'interrompue', tone: 'warning' });
    expect(collectionStatusView('running', 'cancelled')).toEqual({ label: 'annulée', tone: 'warning' });
    expect(collectionStatusView('running', 'failed')).toEqual({ label: 'arrêtée', tone: 'warning' });
    expect(collectionStatusView('pending', 'cancelled')).toEqual({ label: 'non effectuée', tone: 'outline' });
  });
  it('échec réel ou en cours : inchangé', () => {
    expect(collectionStatusView('failed', 'failed')).toEqual({ label: 'échouée', tone: 'destructive' });
    expect(collectionStatusView('running', 'running')).toEqual({ label: 'en cours', tone: 'default' });
    expect(collectionStatusView('done', 'cancelled')).toEqual({ label: 'terminée', tone: 'success' });
    expect(collectionStatusView('pending', 'succeeded')).toEqual({ label: 'en attente', tone: 'outline' });
  });
});

describe('progression affichée (D5, D6)', () => {
  it('volume plafonné au total connu ; mesure brute conservée sans total', () => {
    expect(displayedBytes(426_400_000, 426_200_000)).toBe(426_200_000);
    expect(displayedBytes(100, 200)).toBe(100);
    expect(displayedBytes(100, null)).toBe(100);
  });
  it('temps restant : jamais « 0 ms »', () => {
    expect(displayedEtaMs(0)).toBeNull();
    expect(displayedEtaMs(null)).toBeNull();
    expect(displayedEtaMs(1500)).toBe(1500);
    expect(formatEta(0)).not.toMatch(/0 ms/);
    expect(formatEta(400)).toBe('moins d’1 s');
  });
  it('changement d’étape : l’ETA de l’étape précédente est effacée', () => {
    const progress: ProgressState = {
      phaseFraction: 1, docsDone: 10, docsTotal: 10, bytesDone: 100, bytesTotal: 100, elapsedMs: 9000, etaMs: 0, collections: [],
    };
    let s = operationEventsReducer(initialOperationEventsState, {
      type: 'event',
      event: { type: 'phase', phase: 'restore', index: 4, total: 6, seq: 1, ts: 1 } as OperationEvent,
    });
    s = operationEventsReducer(s, { type: 'event', event: { type: 'progress', progress: { ...progress, etaMs: 5000 }, seq: 2, ts: 2 } as OperationEvent });
    expect(s.progress?.etaMs).toBe(5000);
    s = operationEventsReducer(s, { type: 'event', event: { type: 'phase', phase: 'verify', index: 5, total: 6, seq: 3, ts: 3 } as OperationEvent });
    expect(s.progress?.etaMs).toBeNull();
    expect(s.progress?.bytesDone).toBe(100);
  });
});

describe('état de la source dans le rapport (D7)', () => {
  const report = (sourceUnchanged: VerificationReport['sourceUnchanged'], status: 'pass' | 'warn' | 'skipped' | 'fail', detail: string): VerificationReport => ({
    opId: 'op',
    result: 'not_run',
    sourceUnchanged,
    checks: [{ id: 'source.unchanged', label: 'Source unchanged during the migration', status, detail }],
  });
  it('surveillance jamais démarrée : simple mention, pas d’alerte « standalone server »', () => {
    const n = sourceNotice(report('unknown', 'skipped', 'Not started: the migration stopped before the source fingerprint and the source write monitoring began.'));
    expect(n.kind).toBe('note');
    expect(n.text).toMatch(/^Not started/);
    expect(n.text).not.toMatch(/standalone/);
  });
  it('surveillance indisponible : alerte avec la cause réelle', () => {
    const n = sourceNotice(report('unknown', 'warn', 'Change stream unavailable: standalone server.'));
    expect(n.kind).toBe('alert');
    expect(n.text).toMatch(/standalone server/);
  });
  it('écritures détectées : alerte', () => {
    expect(sourceNotice(report('changed', 'fail', 'Writes were detected')).kind).toBe('alert');
  });
});
