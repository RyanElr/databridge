import { compareLevelLabel, q } from '../text/fr';
import { getConnector, getProfileOr404 } from '../engines/registry';
import { toConnectionApiError } from '../engines/mongodb/errorMapper';
import type { MongoSession } from '../engines/mongodb/session';
import { isAtlasHost } from '../engines/mongodb/uri';
import { lockKey, OperationCancelledError, type RunHandle, type SubmitResult } from '../operations/registry';
import { getRuntime } from '../runtime';
import { getSecretManager } from '../secrets';
import { redactError } from '../security/redact';
import type {
  CollectionProgress,
  CompareReport,
  CompareRequest,
  DbRef,
  LogLevel,
  ProgressState,
} from '../types';
import { CompareAbortedError } from './deep';
import { runComparison, type ComparePhase, type CompareProgressEvent } from './engine';
import { serverLockKey } from '../operations/lockKeys';

/**
 * Lancement d'une comparaison comme opération du registre :
 * type `compare`, classe lecture, verrous PARTAGÉS sur les deux bases, annulable,
 * progression réelle, journal en SQLite, rapport enregistré (`reports.kind = 'compare'`).
 * Aucune écriture MongoDB.
 */

export function compareResultLabel(identical: boolean | null): 'identical' | 'different' | 'unverified' {
  return identical === true ? 'identical' : identical === false ? 'different' : 'unverified';
}

/** Ouvre une session (lecture seule) sur une connexion enregistrée ; erreurs du pilote traduites. */
export async function openConnectionSession(connectionId: string): Promise<MongoSession> {
  const profile = getProfileOr404(connectionId);
  const secret = await (await getSecretManager()).load(profile);
  try {
    return await getConnector(profile.engine).open(profile, secret, { ephemeral: false });
  } catch (err) {
    throw toConnectionApiError(err, { atlas: isAtlasHost(profile.hosts) });
  }
}

async function serverKeyOf(connectionId: string): Promise<string> {
  const session = await openConnectionSession(connectionId);
  try {
    return serverLockKey(await session.identity(), connectionId);
  } catch (err) {
    throw toConnectionApiError(err);
  } finally {
    await session.close();
  }
}

/** Contexte d'exécution : journal (SQLite + bus), étapes, progression réelle. */
class CompareRunContext {
  private readonly startedAt = Date.now();
  private readonly collections = new Map<string, CollectionProgress>();
  private phaseFraction: number | null = 0;
  private lastPersist = 0;

  constructor(
    private readonly handle: RunHandle,
    private readonly nsPrefix: string,
  ) {}

  log(level: LogLevel, message: string): void {
    const entry = getRuntime().history().logs.append(this.handle.opId, level, 'app', message);
    this.handle.publish({ type: 'log', level, source: 'app', message: entry.message });
  }

  phase(phase: ComparePhase, index: number, total: number): void {
    this.handle.setPhase(phase);
    this.phaseFraction = 0;
    this.handle.publish({ type: 'phase', phase, index, total });
    this.publishProgress(true);
  }

  progress(e: CompareProgressEvent): void {
    this.phaseFraction = e.phaseFraction;
    if (e.collection !== undefined) {
      const ns = `${this.nsPrefix}${e.collection}`;
      const cur = this.collections.get(ns) ?? { ns, docsDone: 0, docsTotal: null, status: 'pending' as const };
      const next: CollectionProgress = { ...cur };
      if (e.phase === 'deep') {
        if (e.docsDone !== undefined) next.docsDone = e.docsDone;
        if (e.docsTotal !== undefined) next.docsTotal = e.docsTotal;
      }
      if (e.collectionStatus) next.status = e.collectionStatus;
      if (e.phase === 'metadata' && e.collectionStatus === 'running') next.status = 'pending';
      this.collections.set(ns, next);
    }
    this.publishProgress(e.collectionStatus === 'done');
  }

  snapshot(): ProgressState {
    const collections = [...this.collections.values()].map((c) => ({ ...c }));
    const docsDone = collections.reduce((s, c) => s + c.docsDone, 0);
    const withTotal = collections.filter((c) => c.docsTotal !== null);
    const docsTotal = withTotal.length > 0 && withTotal.length === collections.length
      ? withTotal.reduce((s, c) => s + (c.docsTotal ?? 0), 0)
      : null;
    return {
      phaseFraction: this.phaseFraction,
      docsDone,
      docsTotal,
      bytesDone: 0,
      bytesTotal: null,
      elapsedMs: Date.now() - this.startedAt,
      etaMs: null,
      collections,
    };
  }

  publishProgress(persist = false): void {
    const snap = this.snapshot();
    this.handle.publish({ type: 'progress', progress: snap });
    const now = Date.now();
    if (persist || now - this.lastPersist > 2000) {
      this.lastPersist = now;
      this.persist(snap);
    }
  }

  persist(snap: ProgressState = this.snapshot()): void {
    try {
      const repo = getRuntime().history().operations;
      repo.update(this.handle.opId, { docsDone: snap.docsDone });
      repo.upsertCollections(
        this.handle.opId,
        snap.collections.map((c) => ({
          sourceNs: c.ns,
          targetNs: null,
          docsTotal: c.docsTotal,
          docsDone: c.docsDone,
          bytes: null,
          status: c.status,
        })),
      );
    } catch {
      // La persistance de la progression ne doit jamais faire échouer la comparaison.
    }
  }

  markRunningAs(status: 'failed' | 'pending'): void {
    for (const [ns, c] of this.collections) if (c.status === 'running') this.collections.set(ns, { ...c, status });
  }
}

export interface ExecuteCompareOptions {
  /** Taille des lots de lecture (tests). */
  batchSize?: number;
}

/** Corps de l'opération (exporté pour les tests). */
export async function executeCompare(
  handle: RunHandle,
  req: CompareRequest,
  opts: ExecuteCompareOptions = {},
): Promise<CompareReport> {
  const ctx = new CompareRunContext(handle, `${req.a.db}.`);
  const sessions: MongoSession[] = [];
  ctx.log('info', `Comparaison de ${q(req.a.db)} (A) avec ${q(req.b.db)} (B), niveau « ${compareLevelLabel(req.level)} ». Lecture seule : aucune écriture n’est envoyée aux serveurs.`);
  try {
    const sa = await openConnectionSession(req.a.connectionId);
    sessions.push(sa);
    const sb = await openConnectionSession(req.b.connectionId);
    sessions.push(sb);
    handle.throwIfCancelled();

    const report = await runComparison(
      {
        a: { client: sa.client, db: req.a.db, collections: req.a.collections },
        b: { client: sb.client, db: req.b.db, collections: req.b.collections },
        level: req.level,
        fieldPaths: req.fieldPaths,
        sampleLimit: req.sampleLimit,
        readPreference: getRuntime().settings().readPreference,
        batchSize: opts.batchSize,
        opId: handle.opId,
        refs: { a: req.a, b: req.b },
      },
      {
        signal: handle.signal,
        onPhase: (p, i, n) => ctx.phase(p, i, n),
        onProgress: (e) => ctx.progress(e),
        log: (level, message) => ctx.log(level, message),
      },
    );

    getRuntime().history().reports.create({
      id: report.id,
      opId: handle.opId,
      kind: 'compare',
      result: compareResultLabel(report.identical),
      report,
      createdAt: report.createdAt,
    });
    ctx.persist();
    ctx.log(report.identical === false ? 'warn' : 'info', `${report.summary ?? ''} Rapport ${report.id}.`.trim());
    return report;
  } catch (err) {
    if (err instanceof CompareAbortedError || err instanceof OperationCancelledError || handle.signal.aborted) {
      ctx.markRunningAs('pending');
      ctx.persist();
      ctx.log('warn', `Comparaison annulée. Rien n’a été écrit dans ${q(req.a.db)} ni dans ${q(req.b.db)}.`);
      throw new OperationCancelledError('Comparaison annulée.');
    }
    ctx.markRunningAs('failed');
    ctx.persist();
    ctx.log('error', `Échec de la comparaison de ${q(req.a.db)} avec ${q(req.b.db)} : ${redactError(err)}`);
    throw err;
  } finally {
    await Promise.all(sessions.map((s) => s.close().catch(() => {})));
  }
}

/**
 * Soumet une comparaison au registre. Les identités des deux serveurs sont lues d'abord
 * (une commande `hello` chacun) pour poser des verrous partagés cohérents.
 */
export async function submitCompare(
  input: Omit<CompareRequest, 'sampleLimit'> & { sampleLimit?: number },
  idempotencyKey: string,
  opts: ExecuteCompareOptions = {},
): Promise<SubmitResult> {
  // Sans valeur explicite, le réglage utilisateur `deepCompareSampleLimit` sert de défaut.
  const req: CompareRequest = {
    ...input,
    sampleLimit: input.sampleLimit ?? getRuntime().settings().deepCompareSampleLimit,
  };
  getProfileOr404(req.a.connectionId);
  getProfileOr404(req.b.connectionId);
  const [keyA, keyB] = await Promise.all([serverKeyOf(req.a.connectionId), serverKeyOf(req.b.connectionId)]);
  const destRef: DbRef = { connectionId: req.b.connectionId, db: req.b.db, ...(req.b.collections ? { collections: req.b.collections } : {}) };
  return getRuntime()
    .registry()
    .submit({
      type: 'compare',
      idempotencyKey,
      locks: [
        { key: lockKey(keyA, req.a.db), mode: 'shared' },
        { key: lockKey(keyB, req.b.db), mode: 'shared' },
      ],
      sourceRef: req.a,
      destRef,
      destState: 'not_applicable',
      params: {
        level: req.level,
        fieldPaths: req.fieldPaths,
        sampleLimit: req.sampleLimit,
        ...(req.b.collections ? { destCollections: req.b.collections } : {}),
      },
      run: async (handle) => {
        await executeCompare(handle, req, opts);
      },
    });
}
