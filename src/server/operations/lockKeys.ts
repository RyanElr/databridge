import type { ServerIdentity } from '../types';

/**
 * Clé de serveur UNIQUE des verrous du registre (`lockKey(serverLockKey(identité), base)`),
 * utilisée par TOUTES les opérations : migration (source partagée, destination exclusive),
 * sauvegarde (partagée), restauration (exclusive), comparaison (partagée des deux côtés).
 * Une seule fonction : des clés de formes différentes ne se rencontreraient jamais et
 * laisseraient, par exemple, une comparaison lire une base pendant qu'on y restaure.
 *
 * Forme :
 * - replica set : `rs:<setName>|<hosts de hello triés>` — `hosts` est la configuration du
 *   replica set, identique quel que soit le nom (localhost, 127.0.0.1…) utilisé pour s'y
 *   connecter ; deux replica sets homonymes mais distincts (cas des tests) ne se bloquent pas ;
 * - mongos : `mongos:<hôtes résolus triés>` ; serveur autonome : `single:<hôtes résolus triés>`
 *   (à défaut les hôtes déclarés) ;
 * - à défaut : `process:<processId>`, puis `conn:<connectionId>` si l'identité est inconnue.
 */
export function serverLockKey(identity: ServerIdentity | null | undefined, connectionId?: string): string {
  const fallback = `conn:${connectionId ?? 'unknown'}`;
  if (!identity) return fallback;
  if (identity.setName) return `rs:${identity.setName}|${[...identity.hosts].sort().join(',')}`;
  const prefix = identity.isMongos ? 'mongos' : 'single';
  const hosts = identity.resolvedHosts.length > 0 ? identity.resolvedHosts : identity.hosts;
  if (hosts.length > 0) return `${prefix}:${[...hosts].sort().join(',')}`;
  if (identity.processId) return `process:${identity.processId}`;
  return fallback;
}
