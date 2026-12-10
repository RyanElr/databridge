import type { SecretStore } from './SecretStore';

/**
 * Coffre du système avec reprise des entrées enregistrées sous l'ancien nom du service.
 *
 * - Lecture : service actuel, puis ancien service. Une valeur trouvée sous l'ancien nom est
 *   recopiée sous le nouveau (au mieux) ; l'ancienne entrée est conservée.
 * - Écriture (nouveau mot de passe, ou changement de stockage) : service actuel ; l'ancienne
 *   entrée du même compte, devenue obsolète, est ensuite retirée (au mieux).
 * - Suppression (l'utilisateur oublie le mot de passe) : les deux services.
 *
 * Seul le compte demandé est touché : aucune autre entrée de l'ancien service n'est lue,
 * modifiée ou supprimée.
 */
export class LegacyFallbackSecretStore implements SecretStore {
  readonly kind = 'keyring' as const;

  constructor(
    private readonly primary: SecretStore,
    private readonly legacy: SecretStore,
  ) {}

  async get(account: string): Promise<string | null> {
    const current = await this.primary.get(account);
    if (current !== null) return current;
    const old = await this.legacy.get(account);
    if (old === null) return null;
    // Recopie : la prochaine lecture n'aura plus besoin de l'ancienne entrée.
    await this.primary.set(account, old).catch(() => {});
    return old;
  }

  async set(account: string, secret: string): Promise<void> {
    await this.primary.set(account, secret);
    await this.legacy.delete(account).catch(() => false);
  }

  async delete(account: string): Promise<boolean> {
    let firstError: unknown = null;
    let removed = false;
    for (const store of [this.primary, this.legacy]) {
      try {
        if (await store.delete(account)) removed = true;
      } catch (err) {
        firstError ??= err;
      }
    }
    if (firstError !== null) throw firstError;
    return removed;
  }
}
