import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as statsRoute from '@/app/api/dashboard/stats/route';
import { getListenPort } from '@/server/http/localOrigin';
import { getRuntime, resetRuntimeForTests } from '@/server/runtime';
import type { DashboardStats } from '@/app/api/dashboard/_lib/stats';
import type { OperationStatus, OperationType } from '@/server/types';
import { sessionCookie } from '../helpers/session';

/** Statistiques du tableau de bord : chiffres exacts tirés de SQLite, rien d'inventé. */

const HOST = () => `127.0.0.1:${getListenPort()}`;
const get = (url: string, token = true) =>
  new Request(`http://${HOST()}${url}`, { headers: { host: HOST(), cookie: sessionCookie(), ...(token ? { 'x-dbx-token': getRuntime().csrfToken } : {}) } });

let k = 0;
function op(type: OperationType, status: OperationStatus, bytes = 0, docs = 0, createdAt = `2026-12-0${1 + (k % 8)}T10:00:00.000Z`) {
  k += 1;
  const id = `stat-op-${String(k).padStart(4, '0')}`;
  const repo = getRuntime().history().operations;
  repo.create({ id, type, status, destState: 'not_applicable', idempotencyKey: `stat-key-${k}`, createdAt });
  repo.update(id, { bytesDone: bytes, docsDone: docs });
  return id;
}

function backup(i: number, sizeBytes: number) {
  getRuntime().history().backups.create({
    id: `backup-${String(i).padStart(4, '0')}`,
    db: 'shop',
    collections: 'all',
    filePath: `/tmp/dbx-test-backup-${i}.archive.gz`,
    sizeBytes,
    sha256: 'a'.repeat(64),
    gzip: true,
    createdAt: `2026-12-0${i}T08:00:00.000Z`,
    durationMs: 10,
    origin: 'backup',
    toolVersion: '100.16.1',
    status: 'ok',
  });
}

beforeAll(() => {
  resetRuntimeForTests();
  const conns = getRuntime().history().connections;
  for (const name of ['Prod', 'Staging']) {
    conns.create({
      name,
      engine: 'mongodb',
      mode: 'fields',
      scheme: 'mongodb',
      hosts: ['127.0.0.1:1'], // port fermé : jamais joignable
      tls: { enabled: false },
      options: {},
      secretStorage: 'none',
    });
  }
  op('migration', 'succeeded', 1000, 10);
  op('migration', 'succeeded', 2500, 25);
  op('migration', 'failed', 999_999, 999);
  op('migration', 'interrupted', 5, 5);
  op('migration', 'running', 7, 7);
  op('restore', 'succeeded', 300, 3);
  op('compare', 'succeeded', 0, 42);
  op('backup', 'cancelled');
  backup(1, 100);
  backup(2, 200);
  backup(3, 400);
});

afterAll(() => resetRuntimeForTests());

describe('GET /api/dashboard/stats', () => {
  it('jeton exigé', async () => {
    expect((await statsRoute.GET(get('/api/dashboard/stats', false))).status).toBe(403);
  });

  it('chiffres exacts, bases accessibles inconnues (null) sans demande explicite', async () => {
    const res = await statsRoute.GET(get('/api/dashboard/stats'));
    expect(res.status).toBe(200);
    const s = ((await res.json()) as { data: DashboardStats }).data;
    expect(s.connections.total).toBe(2);
    expect(s.migrations).toEqual({ succeeded: 2, failed: 1, cancelled: 0, interrupted: 1, running: 1, total: 5 });
    // Seules les migrations et restaurations RÉUSSIES comptent dans le volume transféré.
    expect(s.transferred).toEqual({ bytes: 3800, documents: 38, operations: 3 });
    expect(s.operations.total).toBe(8);
    expect(s.operations.running).toBe(1);
    expect(s.operations.byType.compare.succeeded).toBe(1);
    expect(s.operations.byType.backup.cancelled).toBe(1);
    expect(s.backups.total).toBe(3);
    expect(s.backups.totalSizeBytes).toBe(700);
    expect(s.backups.latest.map((b) => b.id)).toEqual(['backup-0003', 'backup-0002', 'backup-0001']);
    expect(JSON.stringify(s.backups.latest)).not.toContain('filePath');
    expect(s.recentActivity).toHaveLength(8);
    expect(s.accessibleDatabases).toBeNull();
    expect(s.databasesProbe).toBeNull();
  });

  it('sur demande, sonde les connexions ; injoignables -> null, jamais un chiffre inventé', async () => {
    const res = await statsRoute.GET(get('/api/dashboard/stats?probe=databases'));
    const s = ((await res.json()) as { data: DashboardStats }).data;
    expect(s.databasesProbe?.connections).toHaveLength(2);
    expect(s.databasesProbe?.connections.every((c) => !c.reachable && c.databases === null)).toBe(true);
    expect(s.accessibleDatabases).toBeNull();
    expect(s.accessibleDatabasesPartial).toBe(true);
    expect((await statsRoute.GET(get('/api/dashboard/stats?probe=all'))).status).toBe(400);
  }, 60_000);
});
