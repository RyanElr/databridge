import type { MongoClient } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { configKey, MongoClientPool, type PoolLimits } from '@/server/engines/mongodb/clientPool';
import type { MongoClientConfig } from '@/server/engines/mongodb/uri';

interface FakeClient {
  connected: boolean;
  closed: boolean;
  connect(): Promise<FakeClient>;
  close(): Promise<void>;
}

function fakeFactory(opts: { fail?: boolean } = {}) {
  const created: FakeClient[] = [];
  const factory = () => {
    const c: FakeClient = {
      connected: false,
      closed: false,
      async connect() {
        if (opts.fail) throw new Error('ECONNREFUSED');
        c.connected = true;
        return c;
      },
      async close() {
        c.closed = true;
      },
    };
    created.push(c);
    return c as unknown as MongoClient;
  };
  return { created, factory };
}

const limits: PoolLimits = { idleMs: 1000, maxAgeMs: 10_000, maxEntries: 2, sweepIntervalMs: 60_000 };
const cfg = (password = 'p'): MongoClientConfig => ({
  uri: 'mongodb://127.0.0.1:1/',
  options: { auth: { username: 'u', password } },
});

describe('MongoClientPool', () => {
  it('réutilise le même client pour la même configuration', async () => {
    const { created, factory } = fakeFactory();
    const pool = new MongoClientPool(limits, factory);
    const a = await pool.acquire('c1', cfg());
    const b = await pool.acquire('c1', cfg());
    expect(a.client).toBe(b.client);
    expect(created).toHaveLength(1);
    a.release();
    b.release();
    await pool.closeAll();
  });

  it('un nouveau mot de passe remplace l’ancien client (fermé à la restitution)', async () => {
    const { created, factory } = fakeFactory();
    const pool = new MongoClientPool(limits, factory);
    const a = await pool.acquire('c1', cfg('old'));
    const b = await pool.acquire('c1', cfg('new'));
    expect(created).toHaveLength(2);
    expect(created[0]?.closed).toBe(false); // encore emprunté
    a.release();
    await new Promise((r) => setImmediate(r));
    expect(created[0]?.closed).toBe(true);
    b.release();
    await pool.closeAll();
  });

  it('ferme les clients inactifs (durée de vie bornée)', async () => {
    let now = 0;
    const { created, factory } = fakeFactory();
    const pool = new MongoClientPool(limits, factory, () => now);
    const a = await pool.acquire('c1', cfg());
    a.release();
    now = 500;
    await pool.sweep();
    expect(created[0]?.closed).toBe(false);
    now = 1600;
    await pool.sweep();
    expect(created[0]?.closed).toBe(true);
    expect(pool.size).toBe(0);
  });

  it('âge maximal : fermé même s’il est utilisé régulièrement, mais jamais pendant un emprunt', async () => {
    let now = 0;
    const { created, factory } = fakeFactory();
    const pool = new MongoClientPool(limits, factory, () => now);
    const a = await pool.acquire('c1', cfg());
    now = 20_000;
    await pool.sweep();
    expect(created[0]?.closed).toBe(false);
    a.release();
    await new Promise((r) => setImmediate(r));
    expect(created[0]?.closed).toBe(true);
  });

  it('invalidate ferme les clients d’une connexion', async () => {
    const { created, factory } = fakeFactory();
    const pool = new MongoClientPool(limits, factory);
    (await pool.acquire('c1', cfg())).release();
    (await pool.acquire('c2', cfg())).release();
    await pool.invalidate('c1');
    expect(created[0]?.closed).toBe(true);
    expect(created[1]?.closed).toBe(false);
    await pool.closeAll();
  });

  it('échec de connexion : entrée retirée, client fermé', async () => {
    const { created, factory } = fakeFactory({ fail: true });
    const pool = new MongoClientPool(limits, factory);
    await expect(pool.acquire('c1', cfg())).rejects.toThrow('ECONNREFUSED');
    expect(pool.size).toBe(0);
    expect(created[0]?.closed).toBe(true);
  });

  it('limite le nombre d’entrées (éviction de la plus ancienne inactive)', async () => {
    let now = 0;
    const { created, factory } = fakeFactory();
    const pool = new MongoClientPool(limits, factory, () => now);
    (await pool.acquire('c1', cfg())).release();
    now = 1;
    (await pool.acquire('c2', cfg())).release();
    now = 2;
    (await pool.acquire('c3', cfg())).release();
    await new Promise((r) => setImmediate(r));
    expect(created[0]?.closed).toBe(true);
    expect(pool.size).toBe(2);
    await pool.closeAll();
  });

  it('la clé dépend du mot de passe mais ne le contient pas', () => {
    const k1 = configKey('c1', cfg('secret-1'));
    const k2 = configKey('c1', cfg('secret-2'));
    expect(k1).not.toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
  });
});
