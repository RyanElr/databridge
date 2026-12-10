import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  assertLoopbackBinding,
  INTERRUPTED_CODE,
  markInterruptedOperations,
  RemoteBindRefusedError,
  runStartup,
  shutdown,
} from '@/server/operations/cleanup';
import { getDataPaths } from '@/server/config/paths';
import { getRuntime, resetRuntimeForTests } from '@/server/runtime';
import type { DestinationState, OperationStatus } from '@/server/types';

/**
 * Démarrage / arrêt : opérations d'une exécution précédente marquées `interrupted`
 * (destState conservé, message clair), refus d'une écoute hors bouclage, purge des
 * temporaires orphelins, annulation des opérations à l'arrêt.
 */

afterAll(() => resetRuntimeForTests());

function seed(id: string, status: OperationStatus, destState: DestinationState, startedAt?: string) {
  getRuntime().history().operations.create({
    id,
    type: 'migration',
    status,
    destState,
    idempotencyKey: `key-${id}`,
    sourceRef: { connectionId: 'conn-aaaaaaaa', db: 'src' },
    destRef: { connectionId: 'conn-bbbbbbbb', db: 'dst' },
    createdAt: '2026-12-01T10:00:00.000Z',
  });
  if (startedAt) getRuntime().history().operations.update(id, { startedAt });
}

describe('assertLoopbackBinding', () => {
  it('accepte le bouclage, refuse HOSTNAME absent, vide ou hors bouclage, sans dérogation', () => {
    for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]', '127.1.2.3']) {
      expect(() => assertLoopbackBinding({ HOSTNAME: h })).not.toThrow();
    }
    for (const h of [undefined, '', '   ', '0.0.0.0', '192.168.1.10', 'my-container', '::']) {
      expect(() => assertLoopbackBinding({ HOSTNAME: h })).toThrow(RemoteBindRefusedError);
    }
    expect(() => assertLoopbackBinding({})).toThrow(/^Démarrage refusé : HOSTNAME n’est pas défini/);
    expect(() => assertLoopbackBinding({ HOSTNAME: '0.0.0.0' })).toThrow(/^Démarrage refusé : HOSTNAME="0\.0\.0\.0" n’est pas une adresse de bouclage/);
  });
});

describe('markInterruptedOperations', () => {
  it('marque queued / running / cancelling en interrupted, conserve destState, épargne les opérations vivantes', () => {
    const h = getRuntime().history();
    seed('op-run-partial', 'running', 'partial', '2026-12-01T10:00:00.000Z');
    seed('op-queued-0001', 'queued', 'untouched');
    seed('op-cancelling1', 'cancelling', 'partial');
    seed('op-done-000001', 'succeeded', 'complete');
    seed('op-alive-00001', 'running', 'untouched');
    const now = new Date('2026-12-01T10:05:00.000Z');
    const marked = markInterruptedOperations(h.operations, h.logs, new Set(['op-alive-00001']), now);
    expect(marked.map((o) => o.id).sort()).toEqual(['op-cancelling1', 'op-queued-0001', 'op-run-partial']);

    const partial = h.operations.get('op-run-partial')!;
    expect(partial.status).toBe('interrupted');
    expect(partial.destState).toBe('partial');
    expect(partial.endedAt).toBe(now.toISOString());
    expect(partial.durationMs).toBe(300_000);
    expect(partial.error?.code).toBe(INTERRUPTED_CODE);
    expect(partial.error?.message).toMatch(/^L’application s’est arrêtée pendant cette opération \(arrêt de l’application\)\. Ce n’est pas une annulation par l’utilisateur\./);
    expect(partial.error?.message).toMatch(/est PARTIELLE/);
    expect(partial.error?.message).toMatch(/rien n’a été supprimé/);
    expect(h.operations.get('op-queued-0001')?.error?.message).toMatch(/n’a pas été modifiée/);
    expect(h.operations.get('op-done-000001')?.status).toBe('succeeded');
    expect(h.operations.get('op-alive-00001')?.status).toBe('running');
    expect(h.logs.list('op-run-partial').map((l) => l.level)).toEqual(['error']);
    // Idempotent.
    expect(markInterruptedOperations(h.operations, h.logs, new Set(['op-alive-00001']), now)).toHaveLength(0);
  });
});

describe('runStartup / shutdown', () => {
  it('au redémarrage : opérations interrompues, temporaires orphelins purgés, une seule fois par processus', async () => {
    resetRuntimeForTests();
    // « Exécution précédente » : opération restée en cours + dossier temporaire orphelin.
    seed('op-previous-01', 'running', 'partial', '2026-12-01T09:00:00.000Z');
    const orphan = path.join(getDataPaths().tmpDir, 'op-previous-01');
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, 'tool.conf'), 'uri: "x"');
    // Archives partielles d'un arrêt brutal (sauvegarde et import), et une archive complète à garder.
    const backups = getDataPaths().backupsDir;
    fs.mkdirSync(backups, { recursive: true });
    const partials = ['op-previous-01.archive.gz.partial', 'import-op-previous-02.archive.gz.partial'].map((n) => path.join(backups, n));
    for (const f of partials) fs.writeFileSync(f, 'partial');
    const complete = path.join(backups, 'op-done-0001.archive.gz');
    fs.writeFileSync(complete, 'complete');
    resetRuntimeForTests(); // nouveau processus simulé (historique rouvert)

    const res = await runStartup({ HOSTNAME: '127.0.0.1' });
    expect(res).not.toBeNull();
    expect(res!.interrupted).toBeGreaterThanOrEqual(1);
    expect(res!.removedTmpDirs).toBe(1);
    expect(res!.removedPartialArchives).toBe(2);
    for (const f of partials) expect(fs.existsSync(f)).toBe(false);
    expect(fs.existsSync(complete)).toBe(true);
    expect(res!.stoppedOrphanTools).toBe(0);
    expect(res!.secretStore).toBe('session');
    expect(fs.existsSync(orphan)).toBe(false);
    const op = getRuntime().history().operations.get('op-previous-01')!;
    expect(op.status).toBe('interrupted');
    expect(op.destState).toBe('partial');
    expect(await runStartup({ HOSTNAME: '127.0.0.1' })).toBeNull();
    await expect(runStartup({ HOSTNAME: '10.0.0.1' })).rejects.toBeInstanceOf(RemoteBindRefusedError);
  });

  it('arrêt : annule les opérations actives, ferme les crochets, idempotent', async () => {
    const registry = getRuntime().registry();
    let aborted = false;
    const { opId } = registry.submit({
      type: 'backup',
      idempotencyKey: 'shutdown-key-0001',
      locks: [],
      run: (h) =>
        new Promise<void>((resolve) => {
          h.signal.addEventListener('abort', () => {
            aborted = true; // ici le runner enverrait SIGINT à mongodump
            setTimeout(resolve, 20);
          });
        }),
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(registry.get(opId)?.status).toBe('running');
    const { registerShutdownHook } = await import('@/server/operations/cleanup');
    let hookCalled = 0;
    registerShutdownHook(() => hookCalled++);
    const p1 = shutdown(2000);
    const p2 = shutdown(2000);
    expect(p1).toBe(p2);
    await p1;
    expect(aborted).toBe(true);
    expect(hookCalled).toBe(1);
    // Le runtime a été fermé : un nouvel accès rouvre l'historique, où l'opération est
    // `interrupted` (arrêt de l'application), JAMAIS `cancelled` (réservé à l'utilisateur).
    const stored = getRuntime().history().operations.get(opId);
    expect(stored?.status).toBe('interrupted');
    expect(stored?.error?.code).toBe(INTERRUPTED_CODE);
    expect(stored?.error?.message).toMatch(/^L’application s’est arrêtée pendant cette opération \(arrêt de l’application\)/);
    const logs = getRuntime().history().logs.list(opId).map((l) => l.message);
    expect(logs.some((m) => /^Arrêt de l’application/.test(m) && /pas une annulation par l’utilisateur/.test(m))).toBe(true);
  });
});
