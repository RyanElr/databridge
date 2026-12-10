import { createHash, randomUUID } from 'node:crypto';
import { ApiError, ErrorCodes } from '../http/apiErrors';
import type { OperationsRepository } from '../history/repositories/operations';
import { redact, redactErrorMessage } from '../security/redact';
import type {
  DbRef,
  DestinationState,
  Operation,
  OperationClass,
  OperationEventInput,
  OperationStatus,
  OperationType,
} from '../types';
import { TERMINAL_STATUSES } from '../types';
import type { EventBus } from './eventBus';

/**
 * Registre des opérations (cf. ARCHITECTURE F, « Concurrence ») :
 * - au plus N écritures (1 par défaut) et M lectures (2 par défaut) simultanées,
 *   les suivantes attendent en file (`queued`) ;
 * - verrous par (identité serveur, base) : exclusif côté destination, partagé côté source ;
 *   un conflit est refusé immédiatement (409) ;
 * - idempotence : une même `Idempotency-Key` renvoie l'`opId` existant (mémoire + contrainte UNIQUE).
 */

export const OPERATION_CLASS: Readonly<Record<OperationType, OperationClass>> = Object.freeze({
  migration: 'write',
  restore: 'write',
  backup: 'read',
  compare: 'read',
  import: 'read',
});

export type LockMode = 'shared' | 'exclusive';
export interface LockRequest {
  key: string;
  mode: LockMode;
}

/** Clé de verrou : identité stable du serveur (cf. identity.ts) + nom de base. */
export function lockKey(serverKey: string, db: string): string {
  return `${serverKey}\u0000${db}`;
}

export class OperationCancelledError extends Error {
  /** Reconnue aussi quand elle vient d'une autre copie du module (empaquetages Next distincts). */
  static override [Symbol.hasInstance](value: unknown): boolean {
    if (this !== OperationCancelledError) return Function.prototype[Symbol.hasInstance].call(this, value);
    return value instanceof Error && value.name === 'OperationCancelledError';
  }

  constructor(message = 'Opération annulée.') {
    super(message);
    this.name = 'OperationCancelledError';
  }
}

/**
 * Arrêt de l'application (SIGINT / SIGTERM) : raison passée à `AbortController.abort()`.
 * L'opération se termine alors `interrupted` (et non `cancelled`) : ce n'est pas l'utilisateur
 * qui l'a annulée. Reconnue par son nom (copies distinctes du module possibles).
 */
export class OperationInterruptedError extends Error {
  static override [Symbol.hasInstance](value: unknown): boolean {
    if (this !== OperationInterruptedError) return Function.prototype[Symbol.hasInstance].call(this, value);
    return value instanceof Error && value.name === 'OperationInterruptedError';
  }

  constructor(message = 'Arrêt de l’application.') {
    super(message);
    this.name = 'OperationInterruptedError';
  }
}

/** Vrai si `signal` a été déclenché par l'arrêt de l'application (et non par l'utilisateur). */
export function isShutdownAbort(signal: AbortSignal | null | undefined): boolean {
  return !!signal?.aborted && signal.reason instanceof OperationInterruptedError;
}

export const INTERRUPTED_CODE = 'INTERRUPTED';

/**
 * Message d'une opération interrompue par l'arrêt de l'application, selon l'état de la
 * destination (conservé tel quel : rien n'est supprimé).
 */
export function interruptedMessage(destState: DestinationState, destDb?: string): string {
  const base =
    'L’application s’est arrêtée pendant cette opération (arrêt de l’application). ' +
    'Ce n’est pas une annulation par l’utilisateur. L’opération n’a pas été reprise.';
  const dest = destDb ? `La base de destination « ${destDb} »` : 'La base de destination';
  switch (destState) {
    case 'partial':
      return `${base} ${dest} est PARTIELLE : elle a été laissée en l’état (rien n’a été supprimé). L’inspecter ou la supprimer manuellement avant de réessayer.`;
    case 'complete':
      return `${base} Le transfert des données était terminé, mais les dernières étapes (vérification, rapport) n’ont pas abouti.`;
    case 'untouched':
      return `${base} ${dest} n’a pas été modifiée.`;
    default:
      return `${base} Cette opération n’a rien écrit.`;
  }
}

/** Journal d'une opération (persisté) : facultatif, utilisé pour tracer un arrêt de l'application. */
export interface RegistryLogSink {
  append(opId: string, level: 'info' | 'warn' | 'error', source: 'app', message: string): unknown;
}

export interface RunHandle {
  readonly opId: string;
  readonly signal: AbortSignal;
  setPhase(phase: string): void;
  setDestState(state: DestinationState): void;
  publish(event: OperationEventInput): void;
  throwIfCancelled(): void;
}

export interface SubmitRequest {
  type: OperationType;
  idempotencyKey: string;
  locks: LockRequest[];
  sourceRef?: DbRef;
  destRef?: DbRef;
  /** Par défaut : `untouched` si une destination existe, sinon `not_applicable`. */
  destState?: DestinationState;
  /** Paramètres non sensibles, persistés et utilisés pour l'empreinte d'idempotence. */
  params?: Record<string, unknown>;
  run: (handle: RunHandle) => Promise<void>;
}

export interface SubmitResult {
  opId: string;
  created: boolean;
  operation: Operation;
}

export interface ConcurrencyLimits {
  maxWrites: number;
  maxReads: number;
}

export interface RegistryOptions {
  bus: EventBus;
  repo?: OperationsRepository;
  limits?: () => ConcurrencyLimits;
  now?: () => Date;
  newId?: () => string;
  /** Nombre d'opérations terminées conservées en mémoire. */
  retainFinished?: number;
}

interface Entry {
  op: Operation;
  cls: OperationClass;
  locks: LockRequest[];
  fingerprint: string;
  controller: AbortController;
  run: SubmitRequest['run'];
  settled: Promise<Operation>;
  resolveSettled: (op: Operation) => void;
  /** Vrai si l'arrêt vient de l'arrêt de l'application (statut final `interrupted`). */
  shutdown?: boolean;
}

const DEFAULT_LIMITS: ConcurrencyLimits = { maxWrites: 1, maxReads: 2 };

function isTerminal(status: OperationStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

function fingerprintOf(req: SubmitRequest): string {
  const payload = JSON.stringify({
    type: req.type,
    locks: [...req.locks].map((l) => `${l.mode}:${l.key}`).sort(),
    sourceRef: req.sourceRef ?? null,
    destRef: req.destRef ?? null,
    params: req.params ?? null,
  });
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Clé réservée de `params` (persistés) qui porte l'empreinte de la demande, pour comparer une
 * même `Idempotency-Key` après un redémarrage (ajout lot 2E, rétrocompatible : les lignes
 * anciennes sans cette clé restent comparées sur le seul type).
 */
export const IDEMPOTENCY_FINGERPRINT_PARAM = '_requestFingerprint';

/** Empreinte persistée : type, références et paramètres (sans les verrous, dérivés du réseau). */
export function persistedFingerprintOf(req: Pick<SubmitRequest, 'type' | 'sourceRef' | 'destRef' | 'params'>): string {
  const params = { ...(req.params ?? {}) };
  delete params[IDEMPOTENCY_FINGERPRINT_PARAM];
  const payload = JSON.stringify({
    type: req.type,
    sourceRef: req.sourceRef ?? null,
    destRef: req.destRef ?? null,
    params: Object.keys(params).length > 0 ? sortKeysDeep(params) : null,
  });
  return createHash('sha256').update(payload).digest('hex');
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortKeysDeep((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

export class OperationRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly byKey = new Map<string, string>();
  private readonly queue: string[] = [];
  private readonly running = new Set<string>();
  private readonly bus: EventBus;
  private readonly repo?: OperationsRepository;
  private readonly limits: () => ConcurrencyLimits;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly retainFinished: number;

  constructor(opts: RegistryOptions) {
    this.bus = opts.bus;
    this.repo = opts.repo;
    this.limits = opts.limits ?? (() => DEFAULT_LIMITS);
    this.now = opts.now ?? (() => new Date());
    this.newId = opts.newId ?? randomUUID;
    this.retainFinished = Math.max(1, opts.retainFinished ?? 200);
  }

  /** Soumet une opération. Synchrone : l'exécution démarre au plus tôt au tour suivant. */
  submit(req: SubmitRequest): SubmitResult {
    const fingerprint = fingerprintOf(req);

    // 1. Idempotence (mémoire, puis historique persistant).
    const knownId = this.byKey.get(req.idempotencyKey);
    if (knownId !== undefined) {
      const known = this.entries.get(knownId);
      if (known) {
        if (known.fingerprint !== fingerprint) this.idempotencyConflict();
        return { opId: known.op.id, created: false, operation: { ...known.op } };
      }
    }
    const stored = this.repo?.getByIdempotencyKey(req.idempotencyKey);
    if (stored) {
      if (stored.type !== req.type) this.idempotencyConflict();
      const storedFp = stored.params[IDEMPOTENCY_FINGERPRINT_PARAM];
      if (typeof storedFp === 'string' && storedFp !== persistedFingerprintOf(req)) this.idempotencyConflict();
      const { params: _p, docsDone: _d, bytesDone: _b, ...op } = stored;
      return { opId: stored.id, created: false, operation: op };
    }

    // 2. Verrous : refus immédiat en cas de conflit avec une opération active ou en file.
    const conflict = this.findLockConflict(req.locks);
    if (conflict) {
      throw new ApiError(
        409,
        ErrorCodes.RESOURCE_LOCKED,
        'Une autre opération utilise déjà cette base.',
        { opId: conflict },
      );
    }

    // 3. Création.
    const id = this.newId();
    const op: Operation = {
      id,
      type: req.type,
      status: 'queued',
      phase: 'queued',
      destState: req.destState ?? (req.destRef ? 'untouched' : 'not_applicable'),
      idempotencyKey: req.idempotencyKey,
      createdAt: this.now().toISOString(),
      ...(req.sourceRef ? { sourceRef: req.sourceRef } : {}),
      ...(req.destRef ? { destRef: req.destRef } : {}),
    };
    this.repo?.create({
      id,
      type: op.type,
      status: op.status,
      phase: op.phase,
      sourceRef: op.sourceRef,
      destRef: op.destRef,
      destState: op.destState,
      idempotencyKey: op.idempotencyKey,
      params: { ...(req.params ?? {}), [IDEMPOTENCY_FINGERPRINT_PARAM]: persistedFingerprintOf(req) },
      createdAt: op.createdAt,
    });

    let resolveSettled!: (op: Operation) => void;
    const settled = new Promise<Operation>((r) => (resolveSettled = r));
    const entry: Entry = {
      op,
      cls: OPERATION_CLASS[req.type],
      locks: req.locks.map((l) => ({ ...l })),
      fingerprint,
      controller: new AbortController(),
      run: req.run,
      settled,
      resolveSettled,
    };
    this.entries.set(id, entry);
    this.byKey.set(req.idempotencyKey, id);
    this.queue.push(id);
    this.publishStatus(entry);
    queueMicrotask(() => this.pump());
    return { opId: id, created: true, operation: { ...op } };
  }

  private idempotencyConflict(): never {
    throw new ApiError(
      409,
      ErrorCodes.IDEMPOTENCY_CONFLICT,
      'Cette clé d’idempotence a déjà servi pour une autre requête.',
    );
  }

  private findLockConflict(locks: LockRequest[]): string | null {
    for (const [id, e] of this.entries) {
      if (isTerminal(e.op.status)) continue;
      for (const held of e.locks) {
        for (const wanted of locks) {
          if (held.key === wanted.key && (held.mode === 'exclusive' || wanted.mode === 'exclusive')) return id;
        }
      }
    }
    return null;
  }

  private runningCount(cls: OperationClass): number {
    let n = 0;
    for (const id of this.running) if (this.entries.get(id)?.cls === cls) n++;
    return n;
  }

  private capacity(cls: OperationClass): number {
    const l = this.limits();
    return cls === 'write' ? Math.max(1, l.maxWrites) : Math.max(1, l.maxReads);
  }

  /** Démarre, dans l'ordre d'arrivée, les opérations en file pour lesquelles une place existe. */
  private pump(): void {
    for (let i = 0; i < this.queue.length; ) {
      const id = this.queue[i] as string;
      const entry = this.entries.get(id);
      if (!entry || entry.op.status !== 'queued') {
        this.queue.splice(i, 1);
        continue;
      }
      if (this.runningCount(entry.cls) < this.capacity(entry.cls)) {
        this.queue.splice(i, 1);
        this.start(entry);
        continue;
      }
      i++;
    }
  }

  private start(entry: Entry): void {
    const { op } = entry;
    this.running.add(op.id);
    const startedAt = this.now();
    op.status = 'running';
    op.phase = 'starting';
    op.startedAt = startedAt.toISOString();
    this.repo?.update(op.id, { status: op.status, phase: op.phase, startedAt: op.startedAt });
    this.publishStatus(entry);

    const signal = entry.controller.signal;
    const handle: RunHandle = {
      opId: op.id,
      signal,
      setPhase: (phase) => {
        op.phase = phase;
        this.repo?.update(op.id, { phase });
      },
      setDestState: (state) => {
        if (op.destState === state) return;
        op.destState = state;
        this.repo?.update(op.id, { destState: state });
        this.publishStatus(entry);
      },
      publish: (event) => {
        this.bus.publish(op.id, event);
      },
      throwIfCancelled: () => {
        if (signal.aborted) throw new OperationCancelledError();
      },
    };

    const stopped = () =>
      entry.shutdown
        ? this.finish(entry, 'interrupted', { code: INTERRUPTED_CODE, message: interruptedMessage(op.destState, op.destRef?.db) })
        : this.finish(entry, 'cancelled');
    Promise.resolve()
      .then(() => entry.run(handle))
      .then(
        () => (signal.aborted ? stopped() : this.finish(entry, 'succeeded')),
        (err: unknown) => {
          if (signal.aborted || err instanceof OperationCancelledError) {
            stopped();
          } else {
            const code = err instanceof ApiError ? String(err.code) : 'OPERATION_FAILED';
            // Message seul (sans nom de classe interne), masqué.
            this.finish(entry, 'failed', { code, message: redactErrorMessage(err) });
          }
        },
      );
  }

  private finish(entry: Entry, status: OperationStatus, error?: { code: string; message: string }): void {
    const { op } = entry;
    const ended = this.now();
    op.status = status;
    // `phase` garde la DERNIÈRE étape réellement atteinte (jamais écrasée par le statut final) :
    // après rechargement, l'interface sait où une opération annulée ou en échec s'est arrêtée.
    op.endedAt = ended.toISOString();
    if (op.startedAt) op.durationMs = Math.max(0, ended.getTime() - Date.parse(op.startedAt));
    if (error) op.error = error;
    this.running.delete(op.id);
    this.repo?.update(op.id, {
      status,
      phase: op.phase,
      destState: op.destState,
      endedAt: op.endedAt,
      durationMs: op.durationMs ?? null,
      ...(error ? { error } : {}),
    });
    this.publishStatus(entry);
    this.bus.close(op.id);
    entry.resolveSettled({ ...op });
    this.trimFinished();
    this.pump();
  }

  private publishStatus(entry: Entry): void {
    this.bus.publish(entry.op.id, { type: 'status', status: entry.op.status, destState: entry.op.destState });
  }

  private trimFinished(): void {
    const finished = [...this.entries.values()].filter((e) => isTerminal(e.op.status));
    const excess = finished.length - this.retainFinished;
    for (let i = 0; i < excess; i++) {
      const e = finished[i];
      if (!e) break;
      this.entries.delete(e.op.id);
      if (this.byKey.get(e.op.idempotencyKey) === e.op.id) this.byKey.delete(e.op.idempotencyKey);
    }
  }

  /** Demande l'annulation. En file : annulée aussitôt. En cours : `cancelling` puis `cancelled`. */
  cancel(opId: string): Operation | null {
    const entry = this.entries.get(opId);
    if (!entry) return null;
    const { op } = entry;
    if (op.status === 'queued') {
      const idx = this.queue.indexOf(opId);
      if (idx !== -1) this.queue.splice(idx, 1);
      entry.controller.abort();
      op.status = 'cancelled';
      op.endedAt = this.now().toISOString();
      this.repo?.update(op.id, { status: op.status, endedAt: op.endedAt });
      this.publishStatus(entry);
      this.bus.close(op.id);
      entry.resolveSettled({ ...op });
      this.pump();
    } else if (op.status === 'running') {
      op.status = 'cancelling';
      this.repo?.update(op.id, { status: op.status });
      this.publishStatus(entry);
      entry.controller.abort();
    }
    return { ...op };
  }

  /**
   * Arrêt de l'application : l'opération est arrêtée comme pour une annulation (signal
   * déclenché, outils enfants arrêtés), mais son statut final est `interrupted` avec un
   * message explicite (`destState` conservé) — jamais `cancelled`, réservé à l'utilisateur.
   * Le statut reste `running` pendant l'arrêt : si le processus meurt avant la fin, le
   * démarrage suivant la marque aussi `interrupted`.
   */
  interrupt(opId: string, logs?: RegistryLogSink | null): Operation | null {
    const entry = this.entries.get(opId);
    if (!entry) return null;
    const { op } = entry;
    if (isTerminal(op.status)) return { ...op };
    const message = 'Arrêt de l’application : arrêt de cette opération (ce n’est pas une annulation par l’utilisateur). Elle ne sera pas reprise.';
    try {
      logs?.append(op.id, 'warn', 'app', message);
    } catch {
      /* journal facultatif */
    }
    this.bus.publish(op.id, { type: 'log', level: 'warn', source: 'app', message: redact(message) });
    entry.shutdown = true;
    if (op.status === 'queued') {
      const idx = this.queue.indexOf(opId);
      if (idx !== -1) this.queue.splice(idx, 1);
      entry.controller.abort(new OperationInterruptedError());
      op.status = 'interrupted';
      op.endedAt = this.now().toISOString();
      op.error = { code: INTERRUPTED_CODE, message: interruptedMessage(op.destState, op.destRef?.db) };
      this.repo?.update(op.id, { status: op.status, endedAt: op.endedAt, error: op.error });
      this.publishStatus(entry);
      this.bus.close(op.id);
      entry.resolveSettled({ ...op });
    } else {
      // `running` ou `cancelling` (annulation déjà demandée : l'arrêt de l'application prime).
      if (!entry.controller.signal.aborted) entry.controller.abort(new OperationInterruptedError());
    }
    return { ...op };
  }

  get(opId: string): Operation | null {
    const e = this.entries.get(opId);
    return e ? { ...e.op } : null;
  }

  /** Opérations connues en mémoire (actives et récemment terminées). */
  list(): Operation[] {
    return [...this.entries.values()].map((e) => ({ ...e.op }));
  }

  /** Promesse résolue quand l'opération atteint un statut définitif. */
  whenSettled(opId: string): Promise<Operation> | null {
    return this.entries.get(opId)?.settled ?? null;
  }

  stats(): { runningWrites: number; runningReads: number; queued: number } {
    return {
      runningWrites: this.runningCount('write'),
      runningReads: this.runningCount('read'),
      queued: this.queue.length,
    };
  }

  /** Identifiants des opérations non terminées (pour le balayage des dossiers temporaires). */
  activeIds(): Set<string> {
    const ids = new Set<string>();
    for (const [id, e] of this.entries) if (!isTerminal(e.op.status)) ids.add(id);
    return ids;
  }
}
