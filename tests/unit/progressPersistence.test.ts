import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import * as detailRoute from '@/app/api/operations/[id]/route';
import type { OperationDetail } from '@/app/api/operations/_lib/service';
import { createManagedContext } from '@/server/backup/opContext';
import { getListenPort } from '@/server/http/localOrigin';
import { createOperationContext } from '@/server/migration/context';
import { markInterruptedOperations } from '@/server/operations/cleanup';
import { ProgressTracker } from '@/server/operations/progress';
import { OperationCancelledError, type RunHandle } from '@/server/operations/registry';
import { getRuntime, resetRuntimeForTests } from '@/server/runtime';
import type { OperationContext } from '@/server/types';
import { sessionCookie } from '../helpers/session';

/**
 * Défauts 1, 2 et 5 du parcours réel : progression conservée à l'arrêt (annulation, échec,
 * interruption), progression jamais `null` dans le détail (reconstituée depuis l'historique
 * après rechargement), dernière étape atteinte conservée dans `operation.phase`.
 * Rechargement simulé par `resetRuntimeForTests()` : nouveau registre et nouveau bus
 * (aucun événement en mémoire), même historique SQLite.
 */

const HOST = () => `127.0.0.1:${getListenPort()}`;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function detail(id: string): Promise<{ status: number; data: OperationDetail }> {
  const res = await detailRoute.GET(
    new Request(`http://${HOST()}/api/operations/${id}`, { headers: { host: HOST(), cookie: sessionCookie(), 'x-dbx-token': getRuntime().csrfToken } }),
    { params: Promise.resolve({ id }) },
  );
  const body = (await res.json()) as { data: OperationDetail };
  return { status: res.status, data: body.data };
}

let n = 0;
function submit(type: 'restore' | 'migration' | 'backup', run: (h: RunHandle) => Promise<void>) {
  n += 1;
  return getRuntime().registry().submit({
    type,
    idempotencyKey: `persist-test-${String(n).padStart(6, '0')}`,
    locks: [],
    destRef: type === 'backup' ? undefined : { connectionId: 'conn-dddddddd', db: 'dbx_test_dst' },
    run,
  });
}

/** Simule une restauration : 3 017 documents mesurés puis arrêt (annulation ou échec). */
async function simulatedRestore(ctx: OperationContext, h: RunHandle, stop: 'cancel' | 'fail'): Promise<void> {
  ctx.phase('preflight', 0, 4);
  ctx.phase('checking-destination', 1, 4);
  ctx.phase('restoring', 2, 4);
  const tracker = new ProgressTracker({
    bytesTotal: 407_400_000,
    collections: [
      { ns: 'dbx_test_dst.orders', docsTotal: 5_000, bytesTotal: 300_000_000 },
      { ns: 'dbx_test_dst.clients', docsTotal: 1_000, bytesTotal: 107_400_000 },
    ],
  });
  ctx.recordCollections?.((c) => ({
    sourceNs: c.ns.replace('dbx_test_dst.', 'dbx_test_src.'),
    targetNs: c.ns,
    bytes: c.ns.endsWith('.orders') ? 300_000_000 : 107_400_000,
  }));
  ctx.progress(tracker.snapshot()); // persistée tout de suite (première mesure)
  // Mesures suivantes dans la fenêtre de limitation : non persistées avant le correctif.
  tracker.updateCollection('dbx_test_dst.orders', { docsDone: 2_017, status: 'running' });
  tracker.setCollectionBytes('dbx_test_dst.orders', 120_000_000);
  ctx.progress(tracker.snapshot());
  tracker.updateCollection('dbx_test_dst.clients', { docsDone: 1_000, status: 'done' });
  ctx.progress(tracker.snapshot());
  if (stop === 'cancel') {
    while (!h.signal.aborted) await tick(5);
  }
  ctx.progress(tracker.snapshot());
  ctx.persistProgress?.();
  if (stop === 'cancel') throw new OperationCancelledError('Restore cancelled.');
  throw new Error('mongorestore failed');
}

beforeEach(() => resetRuntimeForTests());
afterAll(() => resetRuntimeForTests());

describe('progression conservée à l’arrêt et relue après rechargement', () => {
  it('restauration annulée (contexte géré) : compteurs, collections, étape et progression relus', async () => {
    let ctx!: OperationContext;
    const op = submit('restore', async (h) => {
      ctx = createManagedContext(h, 'restore', getRuntime().history());
      await simulatedRestore(ctx, h, 'cancel');
    });
    await tick(30);
    getRuntime().registry().cancel(op.opId);
    const settled = await getRuntime().registry().whenSettled(op.opId);
    expect(settled?.status).toBe('cancelled');
    // Étape d'arrêt conservée (plus remplacée par le statut final).
    expect(settled?.phase).toBe('restoring');

    resetRuntimeForTests(); // rechargement : plus aucun événement en mémoire
    const { status, data } = await detail(op.opId);
    expect(status).toBe(200);
    expect(data.operation.status).toBe('cancelled');
    expect(data.operation.phase).toBe('restoring');
    expect(data.operation.docsDone).toBe(3_017);
    // orders : 120 Mo mesurés ; clients terminée : sa taille mesurée (107,4 Mo).
    expect(data.operation.bytesDone).toBe(120_000_000 + 107_400_000);
    expect(data.collections.map((c) => [c.sourceNs, c.targetNs, c.docsDone, c.status])).toEqual([
      ['dbx_test_src.clients', 'dbx_test_dst.clients', 1_000, 'done'],
      ['dbx_test_src.orders', 'dbx_test_dst.orders', 2_017, 'running'],
    ]);
    // Progression jamais nulle : reconstituée depuis l'historique, sans valeur inventée.
    expect(data.progress).not.toBeNull();
    expect(data.progress.docsDone).toBe(3_017);
    expect(data.progress.docsTotal).toBe(6_000);
    expect(data.progress.bytesDone).toBe(227_400_000);
    expect(data.progress.bytesTotal).toBe(407_400_000);
    expect(data.progress.phaseFraction).toBeNull();
    expect(data.progress.etaMs).toBeNull();
    expect(data.progress.collections.map((c) => c.ns).sort()).toEqual(['dbx_test_dst.clients', 'dbx_test_dst.orders']);
  });

  it('migration en échec (contexte de migration) : mêmes garanties', async () => {
    const h0 = getRuntime().history();
    const op = submit('migration', async (h) => {
      const ctx = createOperationContext(h, 'migration', { logs: h0.logs, operations: h0.operations, tmpDir: '/nonexistent-not-used' });
      await simulatedRestore(ctx, h, 'fail');
    });
    const settled = await getRuntime().registry().whenSettled(op.opId);
    expect(settled?.status).toBe('failed');
    expect(settled?.phase).toBe('restoring');
    resetRuntimeForTests();
    const { data } = await detail(op.opId);
    expect(data.operation.phase).toBe('restoring');
    expect(data.operation.docsDone).toBe(3_017);
    expect(data.collections).toHaveLength(2);
    expect(data.progress.docsDone).toBe(3_017);
  });

  it('interruption (arrêt brutal) : collections persistées périodiquement, étape conservée', async () => {
    const h0 = getRuntime().history();
    const op = submit('restore', async (h) => {
      const ctx = createManagedContext(h, 'restore', h0);
      ctx.phase('restoring', 2, 4);
      const tracker = new ProgressTracker({ collections: [{ ns: 'dbx_test_dst.orders', docsTotal: 10 }] });
      ctx.recordCollections?.((c) => ({ sourceNs: 'dbx_test_src.orders', targetNs: c.ns, bytes: null }));
      tracker.updateCollection('dbx_test_dst.orders', { docsDone: 4, status: 'running' });
      ctx.progress(tracker.snapshot());
      await new Promise(() => {}); // le processus « meurt » ici
    });
    await tick(20);
    // Démarrage suivant : l'opération n'appartient plus au registre de ce processus.
    markInterruptedOperations(h0.operations, h0.logs, new Set());
    const stored = h0.operations.get(op.opId)!;
    expect(stored.status).toBe('interrupted');
    expect(stored.phase).toBe('restoring');
    expect(stored.docsDone).toBe(4);
    expect(h0.operations.listCollections(op.opId)).toEqual([
      { sourceNs: 'dbx_test_src.orders', targetNs: 'dbx_test_dst.orders', docsTotal: 10, docsDone: 4, bytes: null, status: 'running' },
    ]);
  });

  it('annulation en file : l’étape reste « queued » (aucune étape exécutée)', async () => {
    const reg = getRuntime().registry();
    let release!: () => void;
    const blocker = reg.submit({
      type: 'restore',
      idempotencyKey: 'persist-test-blocker',
      locks: [],
      run: () => new Promise<void>((r) => (release = r)),
    });
    await tick();
    const queued = submit('restore', async () => {});
    expect(reg.get(queued.opId)?.status).toBe('queued');
    reg.cancel(queued.opId);
    expect(getRuntime().history().operations.get(queued.opId)?.phase).toBe('queued');
    expect(getRuntime().history().operations.get(queued.opId)?.status).toBe('cancelled');
    release();
    await reg.whenSettled(blocker.opId);
  });
});
