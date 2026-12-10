import { withGuard } from '@/server/http/guard';
import { ok } from '@/server/http/respond';
import { getRuntime, type SecretStoreKind } from '@/server/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export interface HealthPayload {
  status: 'ok' | 'degraded';
  version: string;
  node: string;
  uptimeMs: number;
  /** État de l'historique SQLite. */
  history: 'ok' | 'error';
  /** Type de coffre de secrets ; `null` tant qu'il n'est pas initialisé. */
  secretStore: SecretStoreKind | null;
}

/** Réponse sans cookie de session : statut seul, aucune autre information. */
export interface AnonymousHealthPayload {
  status: 'ok';
}

/**
 * `GET /api/health` : sans cookie de session (démarrage de l'application de bureau,
 * détection d'une instance déjà lancée), seulement `{ status: 'ok' }` ; avec le cookie,
 * l'état détaillé.
 */
export const GET = withGuard({ allowAnonymous: true }, ({ authenticated }) => {
  if (!authenticated) return ok<AnonymousHealthPayload>({ status: 'ok' });
  const rt = getRuntime();
  let history: HealthPayload['history'] = 'ok';
  try {
    rt.history().db.prepare('SELECT 1').get();
  } catch (err) {
    history = 'error';
    console.error('[health] historique indisponible :', err instanceof Error ? err.name : 'error');
  }
  const payload: HealthPayload = {
    status: history === 'ok' ? 'ok' : 'degraded',
    version: rt.version,
    node: process.versions.node,
    uptimeMs: Date.now() - rt.startedAt,
    history,
    secretStore: rt.secretStoreKind,
  };
  return ok(payload);
});
