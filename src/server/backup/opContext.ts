import type { HistoryStore } from '../history';
import { OperationCancelledError, type RunHandle } from '../operations/registry';
import { redact } from '../security/redact';
import { createOpTmpDir, removeOpTmpDir } from '../security/tempFiles';
import { persistProgressState } from '../operations/progressPersistence';
import type {
  CollectionRecordMapper,
  DestinationState,
  LogLevel,
  LogSource,
  OperationContext,
  OperationEventInput,
  OperationType,
  ProgressState,
} from '../types';

/**
 * `OperationContext` construit au-dessus du `RunHandle` du registre :
 * - journaux masqués (`redact`) puis enregistrés dans SQLite et diffusés sur le bus ;
 * - progression diffusée (au plus toutes les 250 ms, sauf forcée) et persistée (1 s) ;
 * - dossier temporaire privé `<dataDir>/tmp/<opId>/`, supprimé par `dispose()`.
 */

const PROGRESS_PUBLISH_MS = 250;
const PROGRESS_PERSIST_MS = 1_000;

export interface ManagedContext extends OperationContext {
  /** Dernière progression publiée. */
  lastProgress(): ProgressState | null;
  /** Publie la dernière progression en attente et la persiste (fin d'étape). */
  flushProgress(): void;
  /** Supprime le dossier temporaire (fichiers `--config` compris). Idempotent, ne lève jamais. */
  dispose(): Promise<void>;
}

export function createManagedContext(handle: RunHandle, type: OperationType, history: HistoryStore): ManagedContext {
  const opId = handle.opId;
  const tmpDir = createOpTmpDir(opId);
  let last: ProgressState | null = null;
  let pending: ProgressState | null = null;
  let lastPublish = 0;
  let lastPersist = 0;
  let disposed = false;
  let mapper: CollectionRecordMapper | null = null;

  const persist = (p: ProgressState) => {
    lastPersist = Date.now();
    persistProgressState(history.operations, opId, p, mapper);
  };

  const publishProgress = (p: ProgressState, force: boolean) => {
    last = p;
    const now = Date.now();
    if (!force && now - lastPublish < PROGRESS_PUBLISH_MS) {
      pending = p;
      return;
    }
    pending = null;
    lastPublish = now;
    handle.publish({ type: 'progress', progress: p });
    if (force || now - lastPersist >= PROGRESS_PERSIST_MS) persist(p);
  };

  const log = (level: LogLevel, source: LogSource, message: string) => {
    const clean = redact(String(message));
    try {
      history.logs.append(opId, level, source, clean);
    } catch {
      // ignore
    }
    handle.publish({ type: 'log', level, source, message: clean });
  };

  return {
    opId,
    type,
    signal: handle.signal,
    tmpDir,
    log,
    warn(code: string, message: string) {
      const clean = redact(message);
      handle.publish({ type: 'warning', code, message: clean });
      log('warn', 'app', clean);
    },
    phase(name: string, index: number, total: number) {
      if (pending) publishProgress(pending, true);
      handle.setPhase(name);
      handle.publish({ type: 'phase', phase: name, index, total });
    },
    progress(state: ProgressState) {
      publishProgress(state, false);
    },
    setDestState(state: DestinationState) {
      handle.setDestState(state);
    },
    throwIfCancelled() {
      if (handle.signal.aborted) throw new OperationCancelledError('Opération annulée.');
    },
    emit(event: OperationEventInput) {
      handle.publish(event);
    },
    recordCollections(m: CollectionRecordMapper | null) {
      mapper = m;
    },
    persistProgress() {
      const p = pending ?? last;
      if (!p) return;
      if (pending) publishProgress(p, true);
      else persist(p);
    },
    lastProgress: () => last,
    flushProgress() {
      const p = pending ?? last;
      if (p) publishProgress(p, true);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      await removeOpTmpDir(opId).catch(() => {});
    },
  };
}
