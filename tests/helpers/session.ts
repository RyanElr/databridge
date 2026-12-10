import { getListenPort } from '@/server/http/localOrigin';
import { getSessionSecret, sessionCookieName } from '@/server/security/sessionAuth';

/**
 * En-tête `Cookie` portant le secret de session de lancement du processus de test
 * (exigé par `withGuard` sur toutes les routes, cf. `src/server/security/sessionAuth.ts`).
 */
export function sessionCookie(port: number = getListenPort()): string {
  return `${sessionCookieName(port)}=${getSessionSecret()}`;
}
