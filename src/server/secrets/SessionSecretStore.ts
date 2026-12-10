import { assertAccount, type SecretStore } from './SecretStore';

/**
 * Magasin en mémoire, perdu à l'arrêt du processus. Utilisé quand l'utilisateur choisit
 * « pour cette session », ou en repli quand le coffre du système est indisponible.
 */
export class SessionSecretStore implements SecretStore {
  readonly kind = 'session' as const;
  private readonly values = new Map<string, string>();

  async get(account: string): Promise<string | null> {
    assertAccount(account);
    return this.values.get(account) ?? null;
  }

  async set(account: string, secret: string): Promise<void> {
    assertAccount(account);
    this.values.set(account, secret);
  }

  async delete(account: string): Promise<boolean> {
    assertAccount(account);
    return this.values.delete(account);
  }

  /** Nombre d'entrées (diagnostic, jamais les valeurs). */
  get size(): number {
    return this.values.size;
  }
}
