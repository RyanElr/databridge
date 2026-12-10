import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as compareRoute from '@/app/api/compare/route';
import * as cancelRoute from '@/app/api/operations/[id]/cancel/route';
import * as eventsRoute from '@/app/api/operations/[id]/events/route';
import * as detailRoute from '@/app/api/operations/[id]/route';
import * as exportRoute from '@/app/api/reports/[id]/export/route';
import { SseParser } from '@/lib/client/useOperationEvents';
import { serverLockKey as backupLockKey } from '@/server/backup/shared';
import { serverKeyFromIdentity } from '@/server/compare/locks';
import { saveSettings } from '@/server/config/settings';
import { resetClientPoolForTests } from '@/server/engines/mongodb/clientPool';
import { withConnectionSession } from '@/server/engines/registry';
import { serverLockKey } from '@/server/operations/lockKeys';
import { lockKey } from '@/server/operations/registry';
import { getListenPort } from '@/server/http/localOrigin';
import { getRuntime, resetRuntimeForTests } from '@/server/runtime';
import { setSecretManagerForTests } from '@/server/secrets';
import type { CompareReport, OperationEvent } from '@/server/types';
import { dropTestDb, randomTestDbName } from '../helpers/randomDb';
import { startReplSet, type TestReplSet } from '../helpers/replsets';
import { sessionCookie } from '../helpers/session';

/**
 * Comparaison lancée par l'API (opération du registre) contre deux replica sets locaux :
 * idempotence, rapport lié, exports, flux SSE réel, annulation, aucune écriture.
 */

const HOST = () => `127.0.0.1:${getListenPort()}`;
let rsA: TestReplSet;
let rsB: TestReplSet;
let connA: string;
let connB: string;
const dbA = randomTestDbName();
const dbB = randomTestDbName();
const SECRET_VALUE = 'VALUE-THAT-MUST-NEVER-LEAK';

function req(method: string, url: string, body?: unknown, extra: Record<string, string> = {}): Request {
  const headers: Record<string, string> = { host: HOST(), cookie: sessionCookie(), 'x-dbx-token': getRuntime().csrfToken, ...extra };
  if (method !== 'GET') headers['content-type'] = 'application/json';
  return new Request(`http://${HOST()}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) });

function profile(name: string, rs: TestReplSet) {
  return getRuntime().history().connections.create({
    name,
    engine: 'mongodb',
    mode: 'fields',
    scheme: 'mongodb',
    hosts: [`127.0.0.1:${rs.port}`],
    tls: { enabled: false },
    options: { replicaSet: rs.setName },
    secretStorage: 'none',
  }).id;
}

async function opcounters(rs: TestReplSet): Promise<Record<string, number>> {
  const s = (await (await rs.admin()).db('admin').command({ serverStatus: 1 })) as { opcounters: Record<string, unknown> };
  return { insert: Number(s.opcounters.insert), update: Number(s.opcounters.update), delete: Number(s.opcounters.delete) };
}

async function readAll(res: Response, timeoutMs = 30_000): Promise<OperationEvent[]> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const parser = new SseParser();
  const out: OperationEvent[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await reader.read();
    if (r.done) return out;
    for (const m of parser.push(r.value)) out.push(JSON.parse(m.data) as OperationEvent);
  }
  throw new Error('Flux SSE non fermé');
}

beforeAll(async () => {
  resetRuntimeForTests();
  setSecretManagerForTests(null);
  [rsA, rsB] = await Promise.all([startReplSet(), startReplSet()]);
  const a = (await rsA.admin()).db(dbA);
  const b = (await rsB.admin()).db(dbB);
  const docs = Array.from({ length: 20_000 }, (_, i) => ({ _id: i, label: `doc-${i}`, payload: 'x'.repeat(100) }));
  await a.collection<{ _id: number; [k: string]: unknown }>('big').insertMany(docs);
  await b.collection<{ _id: number; [k: string]: unknown }>('big').insertMany(docs.map((d) => (d._id === 12_345 ? { ...d, label: SECRET_VALUE } : d)));
  await a.collection<{ _id: number; [k: string]: unknown }>('small').insertMany([{ _id: 1, v: 1 }]);
  await b.collection<{ _id: number; [k: string]: unknown }>('small').insertMany([{ _id: 1, v: 1 }]);
  connA = profile('Cluster A', rsA);
  connB = profile('Cluster B', rsB);
}, 180_000);

afterAll(async () => {
  await resetClientPoolForTests();
  resetRuntimeForTests();
  if (rsA) await dropTestDb(await rsA.admin(), dbA).catch(() => {});
  if (rsB) await dropTestDb(await rsB.admin(), dbB).catch(() => {});
  await rsA?.stop();
  await rsB?.stop();
});

describe('POST /api/compare', () => {
  it('Idempotency-Key obligatoire ; validation', async () => {
    const body = { a: { connectionId: connA, db: dbA }, b: { connectionId: connB, db: dbB } };
    expect((await compareRoute.POST(req('POST', '/api/compare', body))).status).toBe(428);
    expect((await compareRoute.POST(req('POST', '/api/compare', { a: body.a }, { 'idempotency-key': 'cmp-key-invalid-1' }))).status).toBe(422);
  });

  it('lance, suit en SSE, enregistre et exporte le rapport ; aucune écriture ; même clé = même opération', async () => {
    const before = await Promise.all([opcounters(rsA), opcounters(rsB)]);
    const body = { a: { connectionId: connA, db: dbA }, b: { connectionId: connB, db: dbB }, level: 'deep', fieldPaths: true };
    const res = await compareRoute.POST(req('POST', '/api/compare', body, { 'idempotency-key': 'cmp-key-000001' }));
    expect(res.status).toBe(202);
    const started = (await res.json()) as { data: { opId: string; created: boolean } };
    const opId = started.data.opId;
    expect(started.data.created).toBe(true);

    const again = await compareRoute.POST(req('POST', '/api/compare', body, { 'idempotency-key': 'cmp-key-000001' }));
    expect(again.status).toBe(200);
    expect(((await again.json()) as { data: { opId: string } }).data.opId).toBe(opId);

    // Flux SSE réel jusqu'à la fin.
    const events = await readAll(await eventsRoute.GET(req('GET', `/api/operations/${opId}/events`), ctx({ id: opId })));
    expect(events[0]?.type).toBe('snapshot');
    expect(events.some((e) => e.type === 'phase' && e.phase === 'deep')).toBe(true);
    const progress = events.filter((e) => e.type === 'progress');
    expect(progress.length).toBeGreaterThan(0);
    const last = events[events.length - 1];
    expect(last?.type === 'status' && last.status).toBe('succeeded');

    // Détail : rapport lié, collections, journaux.
    const detail = (await (await detailRoute.GET(req('GET', `/api/operations/${opId}`), ctx({ id: opId }))).json()) as {
      data: { operation: { status: string; destState: string; params: Record<string, unknown> }; report: { id: string; result: string; data: CompareReport }; collections: { sourceNs: string; status: string }[]; logCount: number };
    };
    expect(detail.data.operation.status).toBe('succeeded');
    expect(detail.data.operation.destState).toBe('not_applicable');
    expect(detail.data.operation.params.level).toBe('deep');
    expect(detail.data.report.result).toBe('different');
    const report = detail.data.report.data;
    expect(report.identical).toBe(false);
    const big = report.collections.find((c) => c.name === 'big')!;
    expect(big.different).toBe(1);
    expect(big.samples).toEqual([{ _idEJSON: '{"$numberInt":"12345"}', kind: 'different', fieldPaths: ['label'] }]);
    expect(report.collections.find((c) => c.name === 'small')?.contentEqual).toBe(true);
    expect(detail.data.collections.map((c) => c.status)).toEqual(['done', 'done']);
    expect(detail.data.logCount).toBeGreaterThan(1);

    // Exports.
    for (const format of ['json', 'md', 'csv']) {
      const e = await exportRoute.GET(req('GET', `/api/reports/${report.id}/export?format=${format}`), ctx({ id: report.id }));
      expect(e.status).toBe(200);
      expect(e.headers.get('content-disposition')).toContain(`.${format}"`);
      const text = await e.text();
      expect(text).toContain('12345');
      expect(text).not.toContain(SECRET_VALUE);
      expect(text).not.toContain('doc-12345');
    }

    const after = await Promise.all([opcounters(rsA), opcounters(rsB)]);
    expect(after).toEqual(before);
  });

  it('annulation d’une comparaison en cours : cancelled, rien d’écrit', async () => {
    const body = { a: { connectionId: connA, db: dbA }, b: { connectionId: connB, db: dbB }, level: 'deep' };
    const res = await compareRoute.POST(req('POST', '/api/compare', body, { 'idempotency-key': 'cmp-key-cancel-1' }));
    const opId = ((await res.json()) as { data: { opId: string } }).data.opId;
    const stream = eventsRoute.GET(req('GET', `/api/operations/${opId}/events`), ctx({ id: opId }));
    // Attendre le début réel de la lecture approfondie, puis annuler.
    const bus = getRuntime().bus;
    for (let i = 0; i < 400 && !bus.eventsSince(opId, 0).events.some((e) => e.type === 'phase' && e.phase === 'deep'); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const c = await cancelRoute.POST(req('POST', `/api/operations/${opId}/cancel`, {}), ctx({ id: opId }));
    expect(c.status).toBe(200);
    const events = await readAll(await stream);
    const last = events[events.length - 1];
    expect(last?.type === 'status' && last.status).toBe('cancelled');
    const stored = getRuntime().history().operations.get(opId);
    expect(stored?.status).toBe('cancelled');
    expect(getRuntime().history().reports.listByOperation(opId)).toHaveLength(0);
    expect(getRuntime().history().logs.list(opId).some((l) => /^Comparaison annulée\. Rien n’a été écrit/.test(l.message))).toBe(true);
  });

  it('réglage deepCompareSampleLimit : défaut quand la requête ne précise rien, valeur explicite sinon', async () => {
    saveSettings(getRuntime().history().settings, { deepCompareSampleLimit: 3 });
    try {
      const body = { a: { connectionId: connA, db: dbA }, b: { connectionId: connB, db: dbB }, level: 'quick' };
      for (const [k, extra, expected] of [
        ['cmp-key-sample-default', {}, 3],
        ['cmp-key-sample-explicit', { sampleLimit: 7 }, 7],
      ] as const) {
        const res = await compareRoute.POST(req('POST', '/api/compare', { ...body, ...extra }, { 'idempotency-key': k }));
        expect(res.status).toBe(202);
        const opId = ((await res.json()) as { data: { opId: string } }).data.opId;
        await getRuntime().registry().whenSettled(opId);
        expect(getRuntime().history().operations.get(opId)?.params.sampleLimit).toBe(expected);
      }
    } finally {
      saveSettings(getRuntime().history().settings, { deepCompareSampleLimit: 1000 });
    }
  });
});

describe('verrous : clé de serveur unique pour toutes les opérations', () => {
  it('une seule fonction, réexportée aux anciens emplacements', () => {
    expect(serverKeyFromIdentity).toBe(serverLockKey);
    expect(backupLockKey).toBe(serverLockKey);
  });

  it('restauration (exclusive) en cours sur une base : la comparaison (partagée) de cette base est refusée, et inversement', async () => {
    const identity = await withConnectionSession(connB, (s) => s.identity());
    const registry = getRuntime().registry();
    // 1. Verrou exclusif pris EXACTEMENT comme restoreService (clé de backup/shared.ts).
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const restore = registry.submit({
      type: 'restore',
      idempotencyKey: 'lock-restore-0001',
      locks: [{ key: lockKey(backupLockKey(identity, connB), dbB), mode: 'exclusive' }],
      destRef: { connectionId: connB, db: dbB },
      run: () => held,
    });
    try {
      const body = { a: { connectionId: connA, db: dbA }, b: { connectionId: connB, db: dbB } };
      const res = await compareRoute.POST(req('POST', '/api/compare', body, { 'idempotency-key': 'cmp-key-locked-1' }));
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('RESOURCE_LOCKED');
    } finally {
      release();
      await registry.whenSettled(restore.opId);
    }

    // 2. Comparaison (verrou partagé, clé de compare/locks.ts) active : une restauration
    //    exclusive vers la même base est refusée ; une autre lecture partagée est admise.
    let release2!: () => void;
    const held2 = new Promise<void>((r) => (release2 = r));
    const compare = registry.submit({
      type: 'compare',
      idempotencyKey: 'lock-compare-0001',
      locks: [{ key: lockKey(serverKeyFromIdentity(identity, connB), dbB), mode: 'shared' }],
      run: () => held2,
    });
    try {
      expect(() =>
        registry.submit({
          type: 'restore',
          idempotencyKey: 'lock-restore-0002',
          locks: [{ key: lockKey(backupLockKey(identity, connB), dbB), mode: 'exclusive' }],
          run: async () => {},
        }),
      ).toThrow(expect.objectContaining({ code: 'RESOURCE_LOCKED' }));
      const backup = registry.submit({
        type: 'backup',
        idempotencyKey: 'lock-backup-0001',
        locks: [{ key: lockKey(backupLockKey(identity, connB), dbB), mode: 'shared' }],
        run: async () => {},
      });
      await registry.whenSettled(backup.opId);
    } finally {
      release2();
      await registry.whenSettled(compare.opId);
    }
  });
});

