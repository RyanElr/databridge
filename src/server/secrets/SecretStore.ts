/**
 * Magasin de secrets (mots de passe de connexion). Un magasin ne connaît que des chaînes :
 * la clé est l'identifiant de connexion, la valeur le mot de passe.
 *
 * Les implémentations ne journalisent jamais une valeur et ne la renvoient qu'à l'appelant
 * serveur. Le choix du magasin pour une connexion est fait par `SecretManager` (index.ts).
 */

/** Nom du service dans le coffre du système (trousseau macOS, gestionnaire Windows, Secret Service). */
export const SECRET_SERVICE = 'databridge';

/**
 * Nom du service des versions publiées sous l'ancien nom de l'application. Lu seulement pour
 * retrouver les mots de passe déjà enregistrés (cf. `LegacyFallbackSecretStore`).
 */
export const LEGACY_SECRET_SERVICE = 'sk-databridge';

export type SecretBackendKind = 'keyring' | 'session';

export interface SecretStore {
  readonly kind: SecretBackendKind;
  /** `null` si aucune valeur n'est enregistrée pour ce compte. */
  get(account: string): Promise<string | null>;
  set(account: string, secret: string): Promise<void>;
  /** `true` si une valeur existait et a été supprimée. */
  delete(account: string): Promise<boolean>;
}

/** Erreur de magasin, au message toujours dépourvu de secret. */
export class SecretStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretStoreError';
  }
}

/** Compte autorisé dans le coffre : identifiant interne uniquement (pas d'entrée arbitraire). */
export function assertAccount(account: string): void {
  if (typeof account !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(account)) {
    throw new SecretStoreError('Identifiant de secret invalide.');
  }
}
