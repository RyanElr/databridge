import { describe, expect, it } from 'vitest';
import { EventBus } from '@/server/operations/eventBus';
import {
  INTERRUPTED_CODE,
  isShutdownAbort,
  lockKey,
  OperationRegistry,
  type RunHandle,
  type SubmitRequest,
} from '@/server/operations/registry';

/** Tâche contrôlable de l'extérieur. */
function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function makeRegistry(limits = { maxWrites: 1, maxReads: 2 }) {
  const bus = new EventBus({ heartbeatMs: 0 });
  let n = 0;
  const registry = new OperationRegistry({ bus, limits: () => limits, newId: () => `op-${String(++n).padStart(8, '0')}` });
  return { bus, registry };
}

function req(over: Partial<SubmitRequest> & Pick<SubmitRequest, 'type' | 'idempotencyKey'>): SubmitRequest {
  return { locks: [], run: async () => {}, ...over };
}

describe('registre : concurrence', () => {
  it('limite à 1 écriture : la seconde attend en file puis démarre', async () => {
    const { registry } = makeRegistry();
    const d1 = deferred();
    const d2 = deferred();
    const a = registry.submit(req({ type: 'migration', idempotencyKey: 'key-a-000001', run: () => d1.promise }));
    const b = registry.submit(req({ type: 'restore', idempotencyKey: 'key-b-000001', run: () => d2.promise }));
    await tick();
    expect(registry.get(a.opId)?.status).toBe('running');
    expect(registry.get(b.opId)?.status).toBe('queued');
    expect(registry.stats()).toEqual({ runningWrites: 1, runningReads: 0, queued: 1 });
    d1.resolve();
    await registry.whenSettled(a.opId);
    await tick();
    expect(registry.get(a.opId)?.status).toBe('succeeded');
    expect(registry.get(b.opId)?.status).toBe('running');
    d2.resolve();
    await registry.whenSettled(b.opId);
    expect(registry.get(b.opId)?.status).toBe('succeeded');
  });

  it('limite à 2 lectures simultanées, indépendamment des écritures', async () => {
    const { registry } = makeRegistry();
    const ds = [deferred(), deferred(), deferred()];
    const ids = ds.map((d, i) =>
      registry.submit(req({ type: i === 1 ? 'compare' : 'backup', idempotencyKey: `key-r-00000${i}`, run: () => d.promise })).opId,
    );
    const w = deferred();
    const wId = registry.submit(req({ type: 'migration', idempotencyKey: 'key-w-000001', run: () => w.promise })).opId;
    await tick();
    expect(ids.map((id) => registry.get(id)?.status)).toEqual(['running', 'running', 'queued']);
    expect(registry.get(wId)?.status).toBe('running');
    ds[0]?.resolve();
    await registry.whenSettled(ids[0] as string);
    await tick();
    expect(registry.get(ids[2] as string)?.status).toBe('running');
    ds[1]?.resolve();
    ds[2]?.resolve();
    w.resolve();
  });

  it('verrous : destination exclusive, source partagée, conflit refusé (409)', async () => {
    const { registry } = makeRegistry({ maxWrites: 4, maxReads: 4 });
    const d = deferred();
    const srcLock = { key: lockKey('rs0', 'app'), mode: 'shared' as const };
    const dstLock = { key: lockKey('rs1', 'app_copy'), mode: 'exclusive' as const };
    registry.submit(req({ type: 'migration', idempotencyKey: 'key-l-000001', locks: [srcLock, dstLock], run: () => d.promise }));
    // Lire la même source : autorisé.
    expect(() =>
      registry.submit(req({ type: 'backup', idempotencyKey: 'key-l-000002', locks: [{ ...srcLock }] })),
    ).not.toThrow();
    // Écrire dans la même destination : refusé.
    expect(() =>
      registry.submit(req({ type: 'restore', idempotencyKey: 'key-l-000003', locks: [{ ...dstLock }] })),
    ).toThrow(expect.objectContaining({ status: 409, code: 'RESOURCE_LOCKED' }));
    // Lire la destination en cours d'écriture : refusé.
    expect(() =>
      registry.submit(req({ type: 'compare', idempotencyKey: 'key-l-000004', locks: [{ key: dstLock.key, mode: 'shared' }] })),
    ).toThrow(expect.objectContaining({ status: 409 }));
    d.resolve();
    await tick();
    await tick();
    // Une fois terminée, les verrous sont libérés.
    expect(() =>
      registry.submit(req({ type: 'restore', idempotencyKey: 'key-l-000005', locks: [{ ...dstLock }] })),
    ).not.toThrow();
  });
});

describe('registre : idempotence', () => {
  it('la même clé renvoie le même opId sans relancer la tâche', async () => {
    const { registry } = makeRegistry();
    let runs = 0;
    const r = req({
      type: 'backup',
      idempotencyKey: 'key-i-000001',
      params: { db: 'app' },
      run: async () => {
        runs++;
      },
    });
    const a = registry.submit(r);
    const b = registry.submit({ ...r });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.opId).toBe(a.opId);
    await registry.whenSettled(a.opId);
    const c = registry.submit({ ...r });
    expect(c.opId).toBe(a.opId);
    expect(runs).toBe(1);
  });

  it('la même clé avec une autre demande est refusée', () => {
    const { registry } = makeRegistry();
    registry.submit(req({ type: 'backup', idempotencyKey: 'key-i-000002', params: { db: 'a' } }));
    expect(() => registry.submit(req({ type: 'backup', idempotencyKey: 'key-i-000002', params: { db: 'b' } }))).toThrow(
      expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }),
    );
  });
});

describe('registre : fin d’opération', () => {
  it('échec : statut failed, message masqué, destination laissée partial', async () => {
    const { registry, bus } = makeRegistry();
    const events: string[] = [];
    const { opId } = registry.submit(
      req({
        type: 'migration',
        idempotencyKey: 'key-f-000001',
        destRef: { connectionId: 'c2bbbbbb', db: 'app_copy' },
        run: async (h: RunHandle) => {
          h.setDestState('partial');
          throw new Error('mongorestore: mongodb://u:S3cr3t@h refusé');
        },
      }),
    );
    bus.subscribe(opId, (e) => events.push(e.type === 'status' ? `${e.status}/${e.destState}` : e.type), { heartbeatMs: 0 });
    const op = await registry.whenSettled(opId);
    expect(op?.status).toBe('failed');
    expect(op?.destState).toBe('partial');
    expect(op?.error?.message).not.toContain('S3cr3t');
    expect(events).toContain('failed/partial');
  });

  it('annulation en file et en cours', async () => {
    const { registry } = makeRegistry();
    let sawAbort = false;
    const running = registry.submit(
      req({
        type: 'migration',
        idempotencyKey: 'key-c-000001',
        run: (h) =>
          new Promise<void>((_res, rej) => {
            h.signal.addEventListener('abort', () => {
              sawAbort = true;
              rej(new Error('interrompu'));
            });
          }),
      }),
    );
    const queued = registry.submit(req({ type: 'restore', idempotencyKey: 'key-c-000002' }));
    await tick();
    expect(registry.cancel(queued.opId)?.status).toBe('cancelled');
    expect(registry.cancel(running.opId)?.status).toBe('cancelling');
    const op = await registry.whenSettled(running.opId);
    expect(sawAbort).toBe(true);
    expect(op?.status).toBe('cancelled');
    expect(op?.destState).toBe('not_applicable');
  });

  it('échec : message sans nom de classe interne (ApiError: …)', async () => {
    const { registry } = makeRegistry();
    const { ApiError } = await import('@/server/http/apiErrors');
    const { opId } = registry.submit(
      req({
        type: 'migration',
        idempotencyKey: 'key-f-000002',
        run: async () => {
          const err = new ApiError(409, 'PREFLIGHT_BLOCKED', 'Pre-flight checks failed: details.');
          err.name = 'MigrationError';
          throw err;
        },
      }),
    );
    const op = await registry.whenSettled(opId);
    expect(op?.error).toEqual({ code: 'PREFLIGHT_BLOCKED', message: 'Pre-flight checks failed: details.' });
  });

  it('arrêt de l’application : interrupted (jamais cancelled), destState conservé, raison journalisée', async () => {
    const { registry, bus } = makeRegistry();
    const logs: string[] = [];
    const published: string[] = [];
    let shutdownSeen = false;
    const running = registry.submit(
      req({
        type: 'migration',
        idempotencyKey: 'key-s-000001',
        destRef: { connectionId: 'c2bbbbbb', db: 'app_copy' },
        run: (h) =>
          new Promise<void>((_res, rej) => {
            h.setDestState('partial');
            h.signal.addEventListener('abort', () => {
              shutdownSeen = isShutdownAbort(h.signal);
              rej(new Error('stopped'));
            });
          }),
      }),
    );
    const queued = registry.submit(req({ type: 'restore', idempotencyKey: 'key-s-000002' }));
    bus.subscribe(running.opId, (e) => e.type === 'log' && published.push(e.message), { heartbeatMs: 0 });
    await tick();
    const sink = { append: (_id: string, _l: string, _s: string, m: string) => logs.push(m) };
    expect(registry.interrupt(queued.opId, sink)?.status).toBe('interrupted');
    expect(registry.interrupt(running.opId, sink)?.status).toBe('running');
    const op = await registry.whenSettled(running.opId);
    expect(shutdownSeen).toBe(true);
    expect(op?.status).toBe('interrupted');
    expect(op?.destState).toBe('partial');
    expect(op?.error?.code).toBe(INTERRUPTED_CODE);
    expect(op?.error?.message).toMatch(/PARTIELLE/);
    expect(op?.error?.message).toMatch(/^L’application s’est arrêtée pendant cette opération \(arrêt de l’application\)\. Ce n’est pas une annulation par l’utilisateur\./);
    expect(logs.filter((m) => /^Arrêt de l’application/.test(m))).toHaveLength(2);
    expect(published.some((m) => /pas une annulation par l’utilisateur/.test(m))).toBe(true);
    // Une annulation par l'utilisateur reste `cancelled`.
    const user = registry.submit(
      req({
        type: 'migration',
        idempotencyKey: 'key-s-000003',
        run: (h) => new Promise<void>((_res, rej) => h.signal.addEventListener('abort', () => rej(new Error('x')))),
      }),
    );
    await tick();
    registry.cancel(user.opId);
    expect((await registry.whenSettled(user.opId))?.status).toBe('cancelled');
  });
});
