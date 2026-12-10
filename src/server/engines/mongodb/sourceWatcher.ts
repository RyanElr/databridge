import type { ChangeStream, Document, MongoClient } from 'mongodb';
import type { ServerTopology } from '../../types';

/**
 * Surveillance de la base source pendant une migration (cf. ARCHITECTURE F, étape 2) :
 * `db.watch()` en LECTURE SEULE (agrégation `$changeStream`), si la topologie le permet
 * (replica set ou cluster partitionné) et si le compte a le droit `changeStream`.
 * Sinon : statut `unavailable`, et la conclusion « source inchangée » reste `unknown`.
 *
 * Seuls le type d'opération, la collection et l'heure sont conservés : jamais de document.
 * Les écritures sont DÉTECTÉES, pas empêchées (cf. ARCHITECTURE H).
 */

export type WatcherStatus = 'watching' | 'unavailable' | 'failed' | 'stopped';

export interface SourceWatchEvent {
  operationType: string;
  /** Collection concernée, `null` pour un événement de niveau base. */
  coll: string | null;
  at: number;
}

export interface WatchSummary {
  /** `watching` jusqu'à l'arrêt : `stopped` = surveillance complète et sans interruption. */
  status: WatcherStatus;
  reason: string | null;
  eventCount: number;
  /** Premiers événements (au plus `MAX_KEPT_EVENTS`). */
  events: SourceWatchEvent[];
}

export interface SourceWatcher {
  readonly status: WatcherStatus;
  readonly reason: string | null;
  eventCount(): number;
  /** Événements relatifs aux collections indiquées (ou de niveau base). */
  relevantCount(collections: ReadonlySet<string> | null): number;
  stop(): Promise<WatchSummary>;
}

export const MAX_KEPT_EVENTS = 200;
const INIT_TIMEOUT_MS = 10_000;
/** Attente avant l'arrêt pour recevoir les événements déjà écrits (getMore suivant). */
const STOP_DRAIN_MS = 1_000;

export interface StartWatcherOptions {
  topology: ServerTopology;
  serverMajor: number;
  /** Appelé à chaque événement (journal). */
  onEvent?: (e: SourceWatchEvent) => void;
  initTimeoutMs?: number;
}

class UnavailableWatcher implements SourceWatcher {
  readonly status: WatcherStatus = 'unavailable';
  constructor(readonly reason: string) {}
  eventCount(): number {
    return 0;
  }
  relevantCount(): number {
    return 0;
  }
  async stop(): Promise<WatchSummary> {
    return { status: 'unavailable', reason: this.reason, eventCount: 0, events: [] };
  }
}

class ActiveWatcher implements SourceWatcher {
  status: WatcherStatus = 'watching';
  reason: string | null = null;
  private count = 0;
  private readonly kept: SourceWatchEvent[] = [];
  private readonly all: SourceWatchEvent[] = [];
  private stopping = false;
  private loop: Promise<void> | null = null;

  constructor(
    private readonly stream: ChangeStream,
    private readonly onEvent?: (e: SourceWatchEvent) => void,
  ) {}

  record(change: Document): void {
    const ns = change.ns as { coll?: unknown } | undefined;
    const e: SourceWatchEvent = {
      operationType: typeof change.operationType === 'string' ? change.operationType : 'unknown',
      coll: typeof ns?.coll === 'string' ? ns.coll : null,
      at: Date.now(),
    };
    this.count++;
    if (this.kept.length < MAX_KEPT_EVENTS) this.kept.push(e);
    if (this.all.length < 10_000) this.all.push(e);
    this.onEvent?.(e);
  }

  /** Boucle de lecture en mode itérateur (`tryNext`), jusqu'à `stop()`. */
  run(): void {
    this.loop = (async () => {
      while (!this.stopping) {
        try {
          const change = await this.stream.tryNext();
          if (change) this.record(change as Document);
        } catch {
          if (!this.stopping) {
            this.status = 'failed';
            this.reason = 'Le flux de modifications (change stream) a été interrompu.';
          }
          return;
        }
      }
    })();
  }

  eventCount(): number {
    return this.count;
  }

  relevantCount(collections: ReadonlySet<string> | null): number {
    if (collections === null) return this.count;
    // Au-delà de 10 000 événements mémorisés, on reste prudent : tout est compté.
    if (this.count > this.all.length) return this.count;
    return this.all.filter((e) => e.coll === null || collections.has(e.coll)).length;
  }

  /** Lit les derniers événements disponibles, puis ferme le flux. */
  async stop(): Promise<WatchSummary> {
    if (this.status === 'watching') {
      // Dernière lecture : laisse au flux le temps de livrer les événements déjà écrits.
      await sleep(STOP_DRAIN_MS);
    }
    this.stopping = true;
    await this.stream.close().catch(() => {});
    await this.loop?.catch(() => {});
    const final: WatcherStatus = this.status === 'watching' ? 'stopped' : this.status;
    this.status = final;
    return { status: final, reason: this.reason, eventCount: this.count, events: [...this.kept] };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Démarre la surveillance ; ne lève jamais (statut `unavailable` en cas d'impossibilité). */
export async function startSourceWatcher(client: MongoClient, db: string, opts: StartWatcherOptions): Promise<SourceWatcher> {
  if (opts.topology !== 'replicaSet' && opts.topology !== 'sharded') {
    return new UnavailableWatcher('Les flux de modifications (change streams) exigent un replica set ou un cluster shardé.');
  }
  let stream: ChangeStream | null = null;
  try {
    stream = client.db(db).watch([], {
      // Événements DDL (création d'index, de collection…) visibles à partir de MongoDB 6.0.
      ...(opts.serverMajor >= 6 ? { showExpandedEvents: true } : {}),
      batchSize: 100,
      maxAwaitTimeMS: 300,
    });
    // Premier appel : envoie l'agrégation `$changeStream` et établit le curseur
    // (les écritures postérieures seront vues).
    const first = await withTimeout(stream.tryNext(), opts.initTimeoutMs ?? INIT_TIMEOUT_MS);
    const watcher = new ActiveWatcher(stream, opts.onEvent);
    if (first) watcher.record(first as Document);
    watcher.run();
    return watcher;
  } catch (err) {
    await stream?.close().catch(() => {});
    const code = (err as { codeName?: string }).codeName;
    return new UnavailableWatcher(
      code === 'Unauthorized'
        ? 'Le compte source n’est pas autorisé à ouvrir un flux de modifications (droit changeStream).'
        : 'Flux de modifications (change stream) indisponible sur le serveur source.',
    );
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Le flux de modifications (change stream) n’a pas démarré à temps.')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}
