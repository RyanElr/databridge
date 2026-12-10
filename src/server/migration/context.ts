import type { LogsRepository } from '../history/repositories/logs';
import type { OperationsRepository } from '../history/repositories/operations';
import type { RunHandle } from '../operations/registry';
import { redact } from '../security/redact';
import { createOpTmpDir } from '../security/tempFiles';
import type { CollectionRecordMapper, LogLevel, LogSource, OperationContext, OperationType, ProgressState } from '../types';
import { persistProgressState } from '../operations/progressPersistence';

/**
 * `OperationContext` construit à partir d'un `RunHandle` du registre : journal SQLite
 * (masqué par le dépôt) + diffusion SSE (masquée ici), étapes, progression, état de la
 * destination. Tout texte publié passe par `redact()`.
 */

export interface ContextDeps {
  logs?: LogsRepository;
  operations?: OperationsRepository;
  /** Dossier temporaire de l'opération (créé en 0700 si absent). */
  tmpDir?: string;
}

export interface MigrationContext extends OperationContext {
  /** Dernière progression publiée (pour les instantanés). */
  lastProgress(): ProgressState | null;
}

export function createOperationContext(handle: RunHandle, type: OperationType, deps: ContextDeps = {}): MigrationContext {
  const tmpDir = deps.tmpDir ?? createOpTmpDir(handle.opId);
  let last: ProgressState | null = null;
  let lastPersist = 0;
  let mapper: CollectionRecordMapper | null = null;
  const persist = (state: ProgressState) => {
    lastPersist = Date.now();
    if (deps.operations) persistProgressState(deps.operations, handle.opId, state, mapper);
  };
  const ctx: MigrationContext = {
    opId: handle.opId,
    type,
    signal: handle.signal,
    tmpDir,
    log(level: LogLevel, source: LogSource, message: string) {
      const clean = redact(String(message));
      try {
        deps.logs?.append(handle.opId, level, source, clean);
      } catch {
        /* le journal ne doit jamais interrompre l'opération */
      }
      handle.publish({ type: 'log', level, source, message: clean });
    },
    warn(code: string, message: string) {
      const clean = redact(message);
      handle.publish({ type: 'warning', code, message: clean });
      ctx.log('warn', 'app', `[${code}] ${clean}`);
    },
    phase(name: string, index: number, total: number) {
      // Le temps restant mesuré appartient à l'étape qui se termine : il est effacé AVANT
      // l'annonce de la nouvelle étape (jamais « about 0 ms » périmé pendant la suivante).
      if (last && last.etaMs !== null) {
        last = { ...last, etaMs: null };
        handle.publish({ type: 'progress', progress: last });
      }
      handle.setPhase(name);
      handle.publish({ type: 'phase', phase: name, index, total });
    },
    progress(state: ProgressState) {
      last = state;
      handle.publish({ type: 'progress', progress: state });
      if (Date.now() - lastPersist >= 2_000) persist(state);
    },
    recordCollections(m) {
      mapper = m;
    },
    persistProgress() {
      if (last) persist(last);
    },
    setDestState(state) {
      handle.setDestState(state);
    },
    throwIfCancelled() {
      handle.throwIfCancelled();
    },
    emit(event) {
      handle.publish(event);
    },
    lastProgress: () => last,
  };
  return ctx;
}
