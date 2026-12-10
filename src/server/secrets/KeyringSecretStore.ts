import { randomBytes } from 'node:crypto';
import { assertAccount, SECRET_SERVICE, SecretStoreError, type SecretStore } from './SecretStore';

/**
 * Coffre du système d'exploitation via `@napi-rs/keyring`
 * (service « databridge », compte = identifiant de connexion ; reprise de l'ancien
 * nom du service : cf. `LegacyFallbackSecretStore`).
 *
 * Le module natif est chargé à la demande : s'il ne se charge pas (plateforme non prise en
 * charge, Secret Service absent sous Linux…), la sonde échoue et l'application bascule sur
 * le magasin de session.
 */

type KeyringModule = typeof import('@napi-rs/keyring');
type AsyncEntryCtor = KeyringModule['AsyncEntry'];

/** Délai maximal d'une opération (un coffre verrouillé peut attendre une saisie). */
const OP_TIMEOUT_MS = 10_000;

/** Préfixe des entrées jetables de la sonde, clairement identifiables dans le coffre. */
export const PROBE_ACCOUNT_PREFIX = 'databridge-probe-';

async function loadEntryCtor(): Promise<AsyncEntryCtor> {
  const mod = (await import('@napi-rs/keyring')) as KeyringModule;
  if (typeof mod.AsyncEntry !== 'function') throw new SecretStoreError('Module de trousseau invalide.');
  return mod.AsyncEntry;
}

function describe(err: unknown): string {
  // Les erreurs du coffre ne contiennent pas la valeur, mais on reste sobre : nom seulement.
  if (err instanceof Error) return err.name === 'Error' ? 'erreur du trousseau' : err.name;
  return 'erreur du trousseau';
}

export class KeyringSecretStore implements SecretStore {
  readonly kind = 'keyring' as const;

  private constructor(
    private readonly Entry: AsyncEntryCtor,
    private readonly service: string,
  ) {}

  /** Charge le module natif ; lève une `SecretStoreError` s'il est indisponible. */
  static async create(service: string = SECRET_SERVICE): Promise<KeyringSecretStore> {
    try {
      return new KeyringSecretStore(await loadEntryCtor(), service);
    } catch (err) {
      throw new SecretStoreError(`Trousseau du système indisponible (${describe(err)}).`);
    }
  }

  private entry(account: string) {
    assertAccount(account);
    return new this.Entry(this.service, account);
  }

  async get(account: string): Promise<string | null> {
    try {
      return await this.entry(account).getPassword(AbortSignal.timeout(OP_TIMEOUT_MS));
    } catch (err) {
      if (err instanceof SecretStoreError) throw err;
      throw new SecretStoreError(`Lecture impossible dans le trousseau du système (${describe(err)}).`);
    }
  }

  async set(account: string, secret: string): Promise<void> {
    try {
      await this.entry(account).setPassword(secret, AbortSignal.timeout(OP_TIMEOUT_MS));
    } catch (err) {
      if (err instanceof SecretStoreError) throw err;
      throw new SecretStoreError(`Écriture impossible dans le trousseau du système (${describe(err)}).`);
    }
  }

  async delete(account: string): Promise<boolean> {
    try {
      return await this.entry(account).deleteCredential(AbortSignal.timeout(OP_TIMEOUT_MS));
    } catch (err) {
      if (err instanceof SecretStoreError) throw err;
      throw new SecretStoreError(`Suppression impossible dans le trousseau du système (${describe(err)}).`);
    }
  }

  /**
   * Sonde : écrit, relit puis supprime une entrée jetable (`databridge-probe-<aléa>`).
   * Lève une `SecretStoreError` si l'aller-retour échoue.
   */
  async probe(): Promise<void> {
    const account = `${PROBE_ACCOUNT_PREFIX}${randomBytes(6).toString('hex')}`;
    const value = `probe-${randomBytes(12).toString('hex')}`;
    let written = false;
    try {
      await this.set(account, value);
      written = true;
      const read = await this.get(account);
      if (read !== value) throw new SecretStoreError('Le trousseau du système n’a pas renvoyé la valeur écrite.');
    } finally {
      if (written) await this.delete(account).catch(() => false);
    }
  }
}
