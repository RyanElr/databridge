import { getClientPool } from '../engines/mongodb/clientPool';
import type { OperationsRepository } from '../history/repositories/operations';
import type { LogsRepository } from '../history/repositories/logs';
import { isLoopbackHostname } from '../http/localOrigin';
import { getRuntime } from '../runtime';
import { initSecrets } from '../secrets';
import { redactError } from '../security/redact';
import { sweepPartialArchives } from '../backup/shared';
import { reapOrphanTools } from '../process/childRegistry';
import { sweepOrphanTmpDirs } from '../security/tempFiles';
import type { Operation } from '../types';
import { INTERRUPTED_CODE, interruptedMessage } from './registry';

/**
 * Démarrage et arrêt du serveur (appelés par `src/instrumentation.ts`) :
 * - refus de démarrer si HOSTNAME est absent, vide ou n'est pas une adresse de bouclage ;
 * - initialisation du runtime (SQLite) et du coffre de secrets ;
 * - opérations restées `queued` / `running` / `cancelling` d'une exécution précédente
 *   marquées `interrupted`, `destState` CONSERVÉ, message explicite ;
 * - outils mongodump / mongorestore orphelins d'un serveur tué brutalement : arrêtés s'ils
 *   sont formellement identifiés (cf. `process/childRegistry.ts`) ;
 * - purge des dossiers temporaires orphelins et des archives partielles (`*.archive.gz.partial`) ;
 * - arrêt propre sur SIGINT / SIGTERM : arrêt des opérations en cours (les processus
 *   mongodump / mongorestore enfants reçoivent leur signal d'arrêt), statut final
 *   `interrupted` (jamais `cancelled` : ce n'est pas l'utilisateur qui a annulé), `destState`
 *   conservé ; fermeture des flux SSE, du pool MongoDB et de SQLite.
 */

// Code et message partagés avec l'arrêt propre (registre) : un seul libellé pour l'utilisateur.
export { INTERRUPTED_CODE, interruptedMessage };

/**
 * Marque `interrupted` toute opération active en base qui n'appartient pas au registre
 * en mémoire de ce processus. `destState` est conservé. Renvoie les opérations marquées.
 */
export function markInterruptedOperations(
  repo: OperationsRepository,
  logs: LogsRepository | null,
  activeInMemory: ReadonlySet<string> = new Set(),
  now: Date = new Date(),
): Operation[] {
  const marked: Operation[] = [];
  for (const status of ['queued', 'running', 'cancelling'] as const) {
    let offset = 0;
    for (;;) {
      const page = repo.list({ status, limit: 500, offset });
      if (page.length === 0) break;
      let skipped = 0;
      for (const op of page) {
        if (activeInMemory.has(op.id)) {
          skipped++;
          continue;
        }
        const endedAt = op.endedAt ?? now.toISOString();
        const durationMs = op.startedAt ? Math.max(0, now.getTime() - Date.parse(op.startedAt)) : null;
        const message = interruptedMessage(op.destState, op.destRef?.db);
        const updated = repo.update(op.id, {
          status: 'interrupted',
          // `phase` conservée : dernière étape atteinte avant l'interruption.
          endedAt,
          ...(op.durationMs === undefined ? { durationMs } : {}),
          error: { code: INTERRUPTED_CODE, message },
        });
        logs?.append(op.id, 'error', 'app', `Opération interrompue (statut précédent : ${status}). ${message}`, now.getTime());
        if (updated) {
          const { params: _p, docsDone: _d, bytesDone: _b, ...plain } = updated;
          marked.push(plain);
        }
      }
      // Les opérations marquées sortent du filtre : seules les ignorées décalent la page.
      offset += skipped;
      if (page.length < 500) break;
    }
  }
  return marked;
}

export class RemoteBindRefusedError extends Error {
  constructor(hostname: string | undefined) {
    super(
      hostname === undefined || hostname.trim() === ''
        ? 'Démarrage refusé : HOSTNAME n’est pas défini, le serveur écouterait donc sur toutes les interfaces réseau (0.0.0.0). Définir HOSTNAME=127.0.0.1 (npm start et l’application de bureau le font automatiquement).'
        : `Démarrage refusé : HOSTNAME="${hostname}" n’est pas une adresse de bouclage. DataBridge doit écouter sur 127.0.0.1, localhost ou ::1.`,
    );
    this.name = 'RemoteBindRefusedError';
  }
}

/**
 * Lève `RemoteBindRefusedError` si l'écoute n'est pas limitée au bouclage : HOSTNAME absent,
 * vide ou hors bouclage. Aucune dérogation possible.
 */
export function assertLoopbackBinding(env: Record<string, string | undefined> = process.env): void {
  if (!isLoopbackHostname(env.HOSTNAME)) throw new RemoteBindRefusedError(env.HOSTNAME);
}

/* ------------------------------------------------------------------ */
/* Crochets d'arrêt (flux SSE…)                                        */
/* ------------------------------------------------------------------ */

const HOOKS_KEY = Symbol.for('databridge.shutdownHooks');
const STATE_KEY = Symbol.for('databridge.lifecycle');

interface LifecycleState {
  started: boolean;
  shuttingDown: Promise<void> | null;
  handlersInstalled: boolean;
}

function hooks(): Set<() => void> {
  const g = globalThis as unknown as Record<symbol, Set<() => void> | undefined>;
  return (g[HOOKS_KEY] ??= new Set());
}

function lifecycle(): LifecycleState {
  const g = globalThis as unknown as Record<symbol, LifecycleState | undefined>;
  return (g[STATE_KEY] ??= { started: false, shuttingDown: null, handlersInstalled: false });
}

/** Enregistre une fonction appelée à l'arrêt (ex. fermer un flux SSE). Renvoie la désinscription. */
export function registerShutdownHook(fn: () => void): () => void {
  const set = hooks();
  set.add(fn);
  return () => set.delete(fn);
}

export function isShuttingDown(): boolean {
  return lifecycle().shuttingDown !== null;
}

/* ------------------------------------------------------------------ */
/* Démarrage                                                           */
/* ------------------------------------------------------------------ */

export interface StartupResult {
  interrupted: number;
  removedTmpDirs: number;
  removedPartialArchives: number;
  stoppedOrphanTools: number;
  secretStore: string | null;
}

/** Initialisation au démarrage (idempotente dans un même processus). */
export async function runStartup(env: Record<string, string | undefined> = process.env): Promise<StartupResult | null> {
  assertLoopbackBinding(env);
  const state = lifecycle();
  if (state.started) return null;
  state.started = true;

  const rt = getRuntime();
  const history = rt.history();
  const registry = rt.registry();
  const active = registry.activeIds();

  const marked = markInterruptedOperations(history.operations, history.logs, active);
  if (marked.length > 0) {
    console.warn(`[databridge] ${marked.length === 1 ? '1 opération d’une exécution précédente marquée comme interrompue.' : `${marked.length} opérations d’une exécution précédente marquées comme interrompues.`}`);
  }

  // 1. Outils orphelins d'abord : ils écrivent encore dans tmp/ et dans les archives partielles.
  let stopped = 0;
  try {
    stopped = (await reapOrphanTools()).stopped.length;
    if (stopped > 0) console.warn(`[databridge] ${stopped === 1 ? '1 processus orphelin des outils MongoDB d’une exécution précédente arrêté.' : `${stopped} processus orphelins des outils MongoDB d’une exécution précédente arrêtés.`}`);
  } catch (err) {
    console.warn('[databridge] Échec du nettoyage des processus orphelins des outils MongoDB :', redactError(err));
  }

  let removed: string[] = [];
  try {
    removed = await sweepOrphanTmpDirs(registry.activeIds());
  } catch (err) {
    console.warn('[databridge] Échec du nettoyage des fichiers temporaires :', redactError(err));
  }

  // 2. Archives partielles d'opérations qui ne tournent plus (fichiers créés par l'application).
  let removedArchives = 0;
  try {
    removedArchives = await sweepPartialArchives(registry.activeIds());
  } catch (err) {
    console.warn('[databridge] Échec du nettoyage des archives partielles :', redactError(err));
  }

  let secretStore: string | null = null;
  try {
    secretStore = await initSecrets();
  } catch (err) {
    console.warn('[databridge] Échec de l’initialisation du stockage des secrets :', redactError(err));
  }
  return {
    interrupted: marked.length,
    removedTmpDirs: removed.length,
    removedPartialArchives: removedArchives,
    stoppedOrphanTools: stopped,
    secretStore,
  };
}

/* ------------------------------------------------------------------ */
/* Arrêt propre                                                        */
/* ------------------------------------------------------------------ */

/** Délai maximal d'attente des opérations annulées (le runner tue les outils en 20 s au plus). */
export const SHUTDOWN_GRACE_MS = 25_000;

/**
 * Arrête toutes les opérations actives (statut final `interrupted`, raison « Application
 * shutdown » journalisée), attend leur fin (borné), ferme les flux SSE, le pool MongoDB et
 * SQLite. Idempotent.
 */
export function shutdown(graceMs: number = SHUTDOWN_GRACE_MS): Promise<void> {
  const state = lifecycle();
  if (state.shuttingDown) return state.shuttingDown;
  state.shuttingDown = (async () => {
    const rt = getRuntime();
    const waits: Promise<unknown>[] = [];
    try {
      if (rt.historyReady()) {
        const registry = rt.registry();
        const logs = rt.history().logs;
        for (const id of registry.activeIds()) {
          registry.interrupt(id, logs); // déclenche l'AbortSignal : SIGINT immédiat aux processus enfants
          const settled = registry.whenSettled(id);
          if (settled) waits.push(settled);
        }
      }
    } catch (err) {
      console.error('[databridge] Échec de l’arrêt des opérations à la fermeture :', redactError(err));
    }
    if (waits.length > 0) {
      console.warn(`[databridge] Arrêt de l’application : arrêt de ${waits.length === 1 ? '1 opération en cours (marquée interrompue)' : `${waits.length} opérations en cours (marquées interrompues)`}…`);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled(waits),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    for (const fn of [...hooks()]) {
      try {
        fn();
      } catch {
        // ignoré
      }
    }
    hooks().clear();
    await getClientPool().closeAll().catch(() => {});
    try {
      rt.dispose();
    } catch {
      // ignoré
    }
  })();
  return state.shuttingDown;
}

/**
 * Installe les gestionnaires SIGINT / SIGTERM (une seule fois par processus).
 * Next.js appelle `process.exit()` à la fin de son propre nettoyage : la sortie est
 * différée jusqu'à la fin de `shutdown()` (bornée à `graceMs` + 5 s) pour que les
 * outils enfants soient réellement arrêtés et l'historique fermé proprement.
 */
export function installShutdownHandlers(graceMs: number = SHUTDOWN_GRACE_MS): void {
  const state = lifecycle();
  if (state.handlersInstalled) return;
  state.handlersInstalled = true;

  const onSignal = (signal: NodeJS.Signals) => {
    if (state.shuttingDown) return;
    const realExit = process.exit.bind(process);
    const done = shutdown(graceMs);
    let exiting = false;
    const deferredExit = ((code?: number | string | null) => {
      if (exiting) return undefined as never;
      exiting = true;
      const hardStop = setTimeout(() => realExit(code ?? 0), graceMs + 5_000);
      hardStop.unref?.();
      void done.finally(() => {
        clearTimeout(hardStop);
        realExit(code ?? 0);
      });
      return undefined as never;
    }) as typeof process.exit;
    process.exit = deferredExit;
    // Sans autre gestionnaire (ex. serveur lancé autrement que par Next), on sort nous-mêmes.
    if (process.listenerCount(signal) <= 1) {
      void done.finally(() => realExit(signal === 'SIGINT' ? 130 : 143));
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

/**
 * Point d'entrée de `instrumentation.register()` (runtime Node.js) : démarrage, gestionnaires
 * d'arrêt ; une écoute hors bouclage arrête le processus (code 1).
 */
export async function registerNodeRuntime(): Promise<void> {
  try {
    const result = await runStartup();
    installShutdownHandlers();
    if (result && result.interrupted > 0) {
      console.warn(`[databridge] Démarrage : ${result.interrupted === 1 ? '1 opération interrompue enregistrée' : `${result.interrupted} opérations interrompues enregistrées`}.`);
    }
  } catch (err) {
    if (err instanceof RemoteBindRefusedError) {
      console.error(`[databridge] ${err.message}`);
      process.exit(1);
    }
    // Toute autre erreur est journalisée sans secret ; le serveur reste joignable pour l'afficher.
    console.error('[databridge] Échec de l’initialisation au démarrage :', redactError(err));
  }
}
