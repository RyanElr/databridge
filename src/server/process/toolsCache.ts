import type { Env } from '../config/paths';
import { locateTools, type ToolsStatus } from './toolLocator';

/**
 * Cache court de la détection des outils (`<outil> --version` à chaque appel sinon).
 * - durée de vie : `TOOLS_CACHE_TTL_MS` ;
 * - clé : réglage `toolsDir`, `DATABRIDGE_TOOLS_DIR` et `PATH` : un changement de réglage
 *   invalide donc le cache de lui-même (et `PUT /api/settings` le vide explicitement) ;
 * - `refresh: true` force une nouvelle détection (`GET /api/system/tools?refresh=1`) ;
 * - appels simultanés : une seule détection (la promesse est partagée) ; un échec n'est
 *   jamais mis en cache.
 * État accroché à `globalThis` (comme le runtime) : il survit au rechargement à chaud et
 * reste partagé entre les empaquetages de Next.
 */

export const TOOLS_CACHE_TTL_MS = 30_000;

interface CacheEntry {
  key: string;
  at: number;
  value: Promise<ToolsStatus>;
}

interface CacheState {
  entry: CacheEntry | null;
}

const STATE_KEY = Symbol.for('databridge.toolsCache');

function state(): CacheState {
  const g = globalThis as unknown as Record<symbol, CacheState | undefined>;
  return (g[STATE_KEY] ??= { entry: null });
}

export interface CachedLocateOptions {
  toolsDir: string | null;
  env?: Env;
  refresh?: boolean;
  now?: () => number;
  /** Tests : détection injectée. */
  locate?: (opts: { toolsDir: string | null; env: Env }) => Promise<ToolsStatus>;
}

function cacheKey(toolsDir: string | null, env: Env): string {
  return JSON.stringify([toolsDir, env.DATABRIDGE_TOOLS_DIR ?? null, env.PATH ?? env.Path ?? null]);
}

export function getToolsStatus(opts: CachedLocateOptions): Promise<ToolsStatus> {
  const env = opts.env ?? process.env;
  const now = (opts.now ?? Date.now)();
  const key = cacheKey(opts.toolsDir, env);
  const s = state();
  const hit = s.entry;
  if (!opts.refresh && hit && hit.key === key && now - hit.at < TOOLS_CACHE_TTL_MS) return hit.value;
  const locate = opts.locate ?? ((o: { toolsDir: string | null; env: Env }) => locateTools(o));
  const value = locate({ toolsDir: opts.toolsDir, env });
  const entry: CacheEntry = { key, at: now, value };
  s.entry = entry;
  value.catch(() => {
    if (s.entry === entry) s.entry = null;
  });
  return value;
}

/** Vide le cache (réglage `toolsDir` modifié). */
export function invalidateToolsCache(): void {
  state().entry = null;
}
