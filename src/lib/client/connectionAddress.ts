/**
 * Modification de l'adresse d'une connexion enregistrée (PATCH /api/connections/[id] avec `mode`).
 * Le formulaire part du profil enregistré (jamais de mot de passe : le profil n'en contient pas)
 * et produit un corps validé localement avec les mêmes règles que la création.
 */
import type { ConnectionProfileDTO } from '@/server/types';
import type { ConnectionDraftInput } from '@/server/validation/connection';
import {
  AUTH_MECHANISM_OPTIONS,
  buildConnectionDraft,
  draftHasPassword,
  type AuthMechanismOption,
  type ConnectionFormValues,
  type FieldErrors,
} from './connectionDraft';

/** Champs d'adresse comparés pour savoir si l'adresse a changé. */
const ADDRESS_KEYS = ['mode', 'uri', 'scheme', 'hosts', 'username', 'authSource', 'authMechanism', 'tlsEnabled', 'caFile', 'options'] as const;

/** Valeurs de formulaire reconstruites depuis le profil enregistré (mot de passe toujours vide). */
export function formFromProfile(c: ConnectionProfileDTO): ConnectionFormValues {
  const mechanism = (AUTH_MECHANISM_OPTIONS as readonly string[]).includes(c.authMechanism ?? '')
    ? (c.authMechanism as AuthMechanismOption)
    : 'DEFAULT';
  return {
    name: c.name,
    mode: c.mode,
    uri: c.uriWithoutPassword ?? '',
    scheme: c.scheme,
    hosts: c.hosts.join('\n'),
    username: c.username ?? '',
    password: '',
    authSource: c.authSource ?? '',
    authMechanism: mechanism,
    tlsEnabled: c.tls.enabled,
    caFile: c.tls.caFile ?? '',
    options: Object.entries(c.options)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n'),
    savePassword: c.secretStorage === 'keyring',
  };
}

export function addressChanged(a: ConnectionFormValues, b: ConnectionFormValues): boolean {
  return ADDRESS_KEYS.some((k) => a[k] !== b[k]);
}

/**
 * Corps du PATCH « nouvelle adresse ». Sans nouveau mot de passe, `secretStorage` n'est pas
 * envoyé : le serveur conserve alors le mot de passe enregistré (sinon `none` l'effacerait).
 */
export function buildAddressPatch(
  values: ConnectionFormValues,
  keyringAvailable: boolean,
): { patch: ConnectionDraftInput | null; errors: FieldErrors } {
  const { draft, errors } = buildConnectionDraft(values, keyringAvailable);
  if (!draft) return { patch: null, errors };
  if (draftHasPassword(values)) return { patch: draft, errors };
  const rest: ConnectionDraftInput = { ...draft };
  delete rest.secretStorage;
  return { patch: rest, errors };
}
