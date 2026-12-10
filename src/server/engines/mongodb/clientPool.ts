import { createHash } from 'node:crypto';
import { MongoClient } from 'mongodb';
import type { MongoClientConfig } from './uri';

/**
 * Pool de `MongoClient` à durée de vie bornée, partagé par tout le processus
 * (accroché à `globalThis`, comme le runtime, pour survivre au HMR).
 *
 * - Une entrée par (étiquette, configuration) : l'étiquette est l'identifiant de connexion,
 *   la clé inclut une empreinte de la configuration (mot de passe compris, en mémoire seulement).
 * - Une entrée inutilisée depuis `idleMs` ou plus vieille que `maxAgeMs` est fermée
 *   dès qu'aucun emprunt n'est en cours.
 * - `invalidate(tag)` ferme les clients d'une connexion modifiée ou supprimée.
 * - Les brouillons (test sans enregistrement) utilisent `withEphemeralClient`, jamais le pool.
 */

export interface PoolLimits {
  idleMs: number;
  maxAgeMs: number;
  maxEntries: number;
  sweepIntervalMs: number;
}

export const DEFAULT_POOL_LIMITS: PoolLimits = {
  idleMs: 5 * 60_000,
  maxAgeMs: 30 * 60_000,
  maxEntries: 16,
  sweepIntervalMs: 30_000,
};

interface PoolEntry {
  key: string;
  tag: string;
  ready: Promise<MongoClient>;
  client: MongoClient;
  createdAt: number;
  lastUsed: number;
  leases: number;
  /** Marquée pour fermeture (invalidée ou expirée) : plus de nouvel emprunt. */
  retired: boolean;
}

export interface ClientLease {
  readonly client: MongoClient;
  /** Rend le client au pool (idempotent). */
  release(): void;
}

export type ClientFactory = (config: MongoClientConfig) => MongoClient;

const defaultFactory: ClientFactory = (config) => new MongoClient(config.uri, config.options);

/** Empreinte de la configuration (jamais stockée hors mémoire, jamais journalisée). */
export function configKey(tag: string, config: MongoClientConfig): string {
  const h = createHash('sha256');
  h.update(tag);
  h.update('\0');
  h.update(config.uri);
  h.update('\0');
  h.update(JSON.stringify(config.options, Object.keys(config.options).sort()));
  const auth = config.options.auth;
  h.update('\0');
  h.update(auth?.username ?? '');
  h.update('\0');
  h.update(auth?.password ?? '');
  return h.digest('hex');
}

export class MongoClientPool {
  private readonly entries = new Map<string, PoolEntry>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly limits: PoolLimits = DEFAULT_POOL_LIMITS,
    private readonly factory: ClientFactory = defaultFactory,
    private readonly now: () => number = Date.now,
  ) {}

  /** Emprunte un client connecté pour `tag` (connexion au premier emprunt). */
  async acquire(tag: string, config: MongoClientConfig): Promise<ClientLease> {
    const key = configKey(tag, config);
    let entry = this.entries.get(key);
    if (entry && (entry.retired || this.expired(entry))) {
      entry.retired = true;
      this.entries.delete(key);
      void this.closeWhenIdle(entry);
      entry = undefined;
    }
    if (!entry) {
      // Une configuration différente pour la même étiquette rend les anciennes obsolètes.
      for (const other of this.entries.values()) {
        if (other.tag === tag) this.retire(other);
      }
      this.evictIfFull();
      const client = this.factory(config);
      const created: PoolEntry = {
        key,
        tag,
        client,
        ready: client.connect(),
        createdAt: this.now(),
        lastUsed: this.now(),
        leases: 0,
        retired: false,
      };
      this.entries.set(key, created);
      entry = created;
      this.ensureSweeper();
    }
    const e = entry;
    e.leases += 1;
    e.lastUsed = this.now();
    try {
      await e.ready;
    } catch (err) {
      e.leases -= 1;
      if (this.entries.get(key) === e) this.entries.delete(key);
      e.retired = true;
      await e.client.close().catch(() => {});
      throw err;
    }
    let released = false;
    return {
      client: e.client,
      release: () => {
        if (released) return;
        released = true;
        e.leases -= 1;
        e.lastUsed = this.now();
        if (e.retired) void this.closeWhenIdle(e);
      },
    };
  }

  /** Ferme les clients d'une connexion (profil modifié, secret changé, profil supprimé). */
  async invalidate(tag: string): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const e of [...this.entries.values()]) {
      if (e.tag === tag) closing.push(this.retire(e));
    }
    await Promise.all(closing);
  }

  /** Ferme les entrées expirées et non empruntées. */
  async sweep(): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const e of [...this.entries.values()]) {
      if (this.expired(e)) closing.push(this.retire(e));
    }
    await Promise.all(closing);
    if (this.entries.size === 0) this.stopSweeper();
  }

  async closeAll(): Promise<void> {
    this.stopSweeper();
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(all.map((e) => e.client.close(true).catch(() => {})));
  }

  /** Diagnostic : nombre de clients ouverts (sans détail). */
  get size(): number {
    return this.entries.size;
  }

  private expired(e: PoolEntry): boolean {
    const t = this.now();
    return t - e.createdAt >= this.limits.maxAgeMs || (e.leases === 0 && t - e.lastUsed >= this.limits.idleMs);
  }

  private retire(e: PoolEntry): Promise<void> {
    e.retired = true;
    if (this.entries.get(e.key) === e) this.entries.delete(e.key);
    return this.closeWhenIdle(e);
  }

  private async closeWhenIdle(e: PoolEntry): Promise<void> {
    if (e.leases > 0) return; // fermé à la restitution du dernier emprunt
    await e.ready.catch(() => {});
    await e.client.close().catch(() => {});
  }

  private evictIfFull(): void {
    if (this.entries.size < this.limits.maxEntries) return;
    const idle = [...this.entries.values()].filter((e) => e.leases === 0).sort((a, b) => a.lastUsed - b.lastUsed);
    const victim = idle[0];
    if (victim) void this.retire(victim);
  }

  private ensureSweeper(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweep(), this.limits.sweepIntervalMs);
    this.timer.unref?.();
  }

  private stopSweeper(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

const POOL_KEY = Symbol.for('databridge.mongoPool');

/** Pool unique du processus. */
export function getClientPool(): MongoClientPool {
  const g = globalThis as unknown as Record<symbol, MongoClientPool | undefined>;
  return (g[POOL_KEY] ??= new MongoClientPool());
}

/** Réservé aux tests : ferme et oublie le pool courant. */
export async function resetClientPoolForTests(): Promise<void> {
  const g = globalThis as unknown as Record<symbol, MongoClientPool | undefined>;
  const pool = g[POOL_KEY];
  g[POOL_KEY] = undefined;
  await pool?.closeAll();
}

/** Client jetable : connecté, utilisé, puis toujours fermé (brouillons non enregistrés). */
export async function withEphemeralClient<T>(
  config: MongoClientConfig,
  fn: (client: MongoClient) => Promise<T>,
  factory: ClientFactory = defaultFactory,
): Promise<T> {
  const client = factory(config);
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.close(true).catch(() => {});
  }
}
