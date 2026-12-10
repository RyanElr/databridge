import { ApiError } from '../../http/apiErrors';
import type { CheckResult, ConnectionProfile } from '../../types';
import { isLoopbackIp, splitHostPort } from './identity';

/**
 * Sécurité du transport vers MongoDB (règles communes au test de connexion, à la création,
 * à la modification d'un profil et aux contrôles à blanc) :
 * - `authMechanism=PLAIN` (LDAP : mot de passe envoyé EN CLAIR au serveur) sans TLS est
 *   refusé, sauf si tous les hôtes sont des adresses de bouclage ;
 * - TLS désactivé vers un hôte hors bouclage : avertissement (identifiants SCRAM non exposés,
 *   mais données et métadonnées lisibles sur le réseau).
 */

type TransportFields = Pick<ConnectionProfile, 'hosts' | 'tls'> & { authMechanism?: string | undefined };

export const PLAIN_WITHOUT_TLS_CODE = 'INSECURE_AUTH';

export const UNENCRYPTED_REMOTE_WARNING =
  'Connexion non chiffrée (TLS désactivé) vers un serveur distant : les données et métadonnées circulent en clair sur le réseau.';

/** Vrai si `hôte[:port]` désigne la machine locale (localhost, 127.0.0.0/8, ::1). */
export function isLoopbackHostPort(hostPort: string): boolean {
  const { host } = splitHostPort(hostPort.trim());
  const h = host.toLowerCase();
  return h === 'localhost' || isLoopbackIp(h);
}

export function allHostsLoopback(hosts: readonly string[]): boolean {
  return hosts.length > 0 && hosts.every(isLoopbackHostPort);
}

/** Lève une `ApiError` 400 `INSECURE_AUTH` pour PLAIN sans TLS vers un hôte hors bouclage. */
export function assertSafeAuthTransport(f: TransportFields): void {
  if ((f.authMechanism ?? '').toUpperCase() !== 'PLAIN') return;
  if (f.tls.enabled || allHostsLoopback(f.hosts)) return;
  throw new ApiError(
    400,
    PLAIN_WITHOUT_TLS_CODE,
    'authMechanism=PLAIN transmet le mot de passe en clair : activer TLS pour cette connexion (seules les adresses locales peuvent utiliser PLAIN sans TLS).',
  );
}

/** Avertissements de transport (liste vide si rien à signaler). */
export function transportWarnings(f: TransportFields): string[] {
  return !f.tls.enabled && !allHostsLoopback(f.hosts) ? [UNENCRYPTED_REMOTE_WARNING] : [];
}

/**
 * Contrôle `warn` des contrôles à blanc quand TLS est désactivé vers un hôte hors bouclage,
 * `null` sinon. `side` : libellé du côté concerné (`source`, `destination`).
 * Utilisé par les contrôles à blanc de restauration et de migration (`migration/preflight.ts`).
 */
export function transportCheck(side: 'source' | 'destination', f: TransportFields): CheckResult | null {
  if (transportWarnings(f).length === 0) return null;
  return {
    id: `${side}.transport`,
    label: side === 'source' ? 'Chiffrement de la connexion source' : 'Chiffrement de la connexion de destination',
    status: 'warn',
    detail: `TLS est désactivé pour la connexion ${side === 'source' ? 'source' : 'de destination'} vers ${f.hosts.join(', ')} : les données et métadonnées circulent en clair sur le réseau. Activer TLS si ce serveur n’est pas sur un réseau de confiance.`,
  };
}
