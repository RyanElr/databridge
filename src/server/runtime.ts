import pkg from '../../package.json';
import type { Env } from './config/paths';
import { loadSettings, type Settings } from './config/settings';
import { createHistoryStore, type HistoryStore } from './history';
import { openHistoryDatabase } from './history/sqlite';
import { EventBus } from './operations/eventBus';
import { OperationRegistry } from './operations/registry';
import { generateCsrfToken } from './security/csrfToken';

/**
 * État serveur unique, accroché à `globalThis` : il survit au rechargement à chaud (HMR)
 * et reste partagé entre les routes. Aucune autre variable de module ne garde d'état.
 *
 * La création est sans effet de bord : la base SQLite n'est ouverte (et le dossier de
 * données créé) qu'au premier appel de `history()`.
 */

export type SecretStoreKind = 'keyring' | 'session';

export interface Runtime {
  readonly version: string;
  readonly startedAt: number;
  /** Jeton de session (CSRF), régénéré à chaque démarrage du processus. */
  readonly csrfToken: string;
  readonly bus: EventBus;
  /** Historique SQLite (ouvert à la demande). */
  history(): HistoryStore;
  /** Vrai si l'historique a déjà été ouvert avec succès. */
  historyReady(): boolean;
  settings(): Settings;
  /** Registre des opérations (créé avec l'historique). */
  registry(): OperationRegistry;
  /** Type de coffre de secrets ; `null` tant que le magasin n'est pas initialisé (lot 1). */
  secretStoreKind: SecretStoreKind | null;
  /** Ferme les ressources (tests, arrêt). */
  dispose(): void;
}

const RUNTIME_KEY = Symbol.for('databridge.runtime');

export function createRuntime(env: Env = process.env): Runtime {
  const bus = new EventBus();
  let store: HistoryStore | null = null;
  let registry: OperationRegistry | null = null;

  const history = (): HistoryStore => {
    if (!store) store = createHistoryStore(openHistoryDatabase(env));
    return store;
  };
  const settings = (): Settings => loadSettings(history().settings);

  const runtime: Runtime = {
    version: pkg.version,
    startedAt: Date.now(),
    csrfToken: generateCsrfToken(),
    bus,
    history,
    historyReady: () => store !== null,
    settings,
    registry: () => {
      if (!registry) {
        const h = history();
        registry = new OperationRegistry({
          bus,
          repo: h.operations,
          limits: () => {
            const s = settings();
            return { maxWrites: s.maxConcurrentWrites, maxReads: s.maxConcurrentReads };
          },
        });
      }
      return registry;
    },
    secretStoreKind: null,
    dispose: () => {
      bus.dispose();
      store?.close();
      store = null;
      registry = null;
    },
  };
  return runtime;
}

export function getRuntime(): Runtime {
  const g = globalThis as unknown as Record<symbol, Runtime | undefined>;
  return (g[RUNTIME_KEY] ??= createRuntime());
}

/** Réservé aux tests : ferme et oublie le runtime courant. */
export function resetRuntimeForTests(): void {
  const g = globalThis as unknown as Record<symbol, Runtime | undefined>;
  g[RUNTIME_KEY]?.dispose();
  g[RUNTIME_KEY] = undefined;
}
