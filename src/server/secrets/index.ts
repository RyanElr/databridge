import { getRuntime } from '../runtime';
import { registerSecret } from '../security/redact';
import type { ConnectionProfile, ConnectionSecret, SecretStorage } from '../types';
import { KeyringSecretStore } from './KeyringSecretStore';
import { LegacyFallbackSecretStore } from './LegacyFallbackSecretStore';
import { LEGACY_SECRET_SERVICE, SECRET_SERVICE, SecretStoreError, type SecretBackendKind, type SecretStore } from './SecretStore';
import { SessionSecretStore } from './SessionSecretStore';

export { LEGACY_SECRET_SERVICE, SECRET_SERVICE, SecretStoreError, type SecretBackendKind, type SecretStore } from './SecretStore';
export { KeyringSecretStore, PROBE_ACCOUNT_PREFIX } from './KeyringSecretStore';
export { SessionSecretStore } from './SessionSecretStore';
export { LegacyFallbackSecretStore } from './LegacyFallbackSecretStore';

/**
 * Gestion des mots de passe de connexion (cf. ARCHITECTURE B « Coffre OS »).
 *
 * - Au démarrage, le coffre du système est sondé (écriture / lecture / suppression d'une entrée
 *   jetable). En cas d'échec : repli sur la mémoire de session, signalé par `kind = 'session'`.
 * - L'enregistrement dans le coffre est FACULTATIF et choisi par connexion :
 *   `keyring` (coffre du système), `session` (mémoire, perdu à l'arrêt) ou `none` (rien).
 * - Tout secret qui passe par ce module est enregistré auprès de `redact()`.
 * - Sous Vitest, le coffre réel n'est jamais utilisé, sauf `DATABRIDGE_SECRET_STORE=keyring`.
 *   `DATABRIDGE_SECRET_STORE=session` force le magasin de session en toute circonstance.
 */

export type StoredSecretStorage = Exclude<SecretStorage, 'none'>;

export interface SecretManager {
  /** Magasin effectif des demandes « coffre » : `keyring` si le coffre fonctionne, sinon `session`. */
  readonly kind: SecretBackendKind;
  readonly keyringAvailable: boolean;
  /** Raison de l'indisponibilité du coffre (sans secret), `null` s'il est disponible. */
  readonly keyringError: string | null;
  /** Mot de passe enregistré pour ce profil, ou `null`. */
  load(profile: Pick<ConnectionProfile, 'id' | 'secretStorage'>): Promise<ConnectionSecret | null>;
  has(profile: Pick<ConnectionProfile, 'id' | 'secretStorage'>): Promise<boolean>;
  /**
   * Enregistre le mot de passe et renvoie le stockage effectif
   * (`session` si `keyring` est demandé mais indisponible).
   */
  save(connectionId: string, password: string, requested: StoredSecretStorage): Promise<StoredSecretStorage>;
  /** Oublie le mot de passe partout (coffre et session). */
  forget(connectionId: string): Promise<void>;
  /**
   * Déplace le mot de passe existant vers un autre stockage ; `none` l'oublie.
   * Renvoie le stockage effectif.
   */
  move(profile: Pick<ConnectionProfile, 'id' | 'secretStorage'>, to: SecretStorage): Promise<SecretStorage>;
}

/** Enregistre auprès de `redact` chaque valeur distincte une seule fois (pour toute la durée du processus). */
class RedactionTracker {
  private readonly seen = new Set<string>();
  track(value: string): void {
    if (value.length === 0 || this.seen.has(value)) return;
    this.seen.add(value);
    registerSecret(value);
  }
}

export function createSecretManager(options: {
  keyring: SecretStore | null;
  keyringError?: string | null;
  session?: SecretStore;
}): SecretManager {
  const keyring = options.keyring;
  const session = options.session ?? new SessionSecretStore();
  const redaction = new RedactionTracker();
  /** Copie mémoire des valeurs lues dans le coffre : évite de le solliciter à chaque requête. */
  const keyringCache = new Map<string, string>();

  const storeFor = (storage: StoredSecretStorage): SecretStore =>
    storage === 'keyring' && keyring ? keyring : session;

  const effective = (storage: StoredSecretStorage): StoredSecretStorage =>
    storage === 'keyring' && keyring ? 'keyring' : 'session';

  async function readRaw(id: string, storage: SecretStorage): Promise<string | null> {
    if (storage === 'none') return null;
    if (storage === 'keyring' && keyring) {
      const cached = keyringCache.get(id);
      if (cached !== undefined) return cached;
      const value = await keyring.get(id);
      if (value !== null) keyringCache.set(id, value);
      return value;
    }
    return session.get(id);
  }

  const manager: SecretManager = {
    kind: keyring ? 'keyring' : 'session',
    keyringAvailable: keyring !== null,
    keyringError: keyring ? null : (options.keyringError ?? 'Trousseau du système indisponible.'),

    async load(profile) {
      const value = await readRaw(profile.id, profile.secretStorage);
      if (value === null || value.length === 0) return null;
      redaction.track(value);
      return { password: value };
    },

    async has(profile) {
      try {
        return (await readRaw(profile.id, profile.secretStorage)) !== null;
      } catch {
        return false;
      }
    },

    async save(id, password, requested) {
      if (typeof password !== 'string' || password.length === 0) {
        throw new SecretStoreError('Mot de passe vide.');
      }
      redaction.track(password);
      const target = effective(requested);
      await storeFor(target).set(id, password);
      if (target === 'keyring') {
        keyringCache.set(id, password);
        await session.delete(id);
      } else if (keyring) {
        // Un ancien mot de passe dans le coffre ne doit pas survivre à un changement.
        keyringCache.delete(id);
        await keyring.delete(id).catch(() => false);
      }
      return target;
    },

    async forget(id) {
      keyringCache.delete(id);
      await session.delete(id);
      if (keyring) await keyring.delete(id);
    },

    async move(profile, to) {
      if (to === 'none') {
        await manager.forget(profile.id);
        return 'none';
      }
      const current = await readRaw(profile.id, profile.secretStorage);
      if (current === null) return effective(to);
      return manager.save(profile.id, current, to);
    },
  };
  return manager;
}

/* ------------------------------------------------------------------ */
/* Instance unique (accrochée à globalThis, comme le runtime)          */
/* ------------------------------------------------------------------ */

const MANAGER_KEY = Symbol.for('databridge.secrets');

type Holder = { promise: Promise<SecretManager> | null };

function holder(): Holder {
  const g = globalThis as unknown as Record<symbol, Holder | undefined>;
  return (g[MANAGER_KEY] ??= { promise: null });
}

/** Choix du coffre selon l'environnement (cf. en-tête du module). */
export function secretStoreModeFromEnv(env: Record<string, string | undefined> = process.env): 'probe' | 'session' {
  const forced = env.DATABRIDGE_SECRET_STORE?.trim().toLowerCase();
  if (forced === 'session') return 'session';
  if (forced === 'keyring') return 'probe';
  if (env.VITEST !== undefined && env.VITEST !== '') return 'session';
  return 'probe';
}

async function initialize(): Promise<SecretManager> {
  let manager: SecretManager;
  if (secretStoreModeFromEnv() === 'session') {
    manager = createSecretManager({ keyring: null, keyringError: 'Trousseau du système désactivé par la configuration.' });
  } else {
    try {
      const store = await KeyringSecretStore.create(SECRET_SERVICE);
      await store.probe();
      // Mots de passe enregistrés sous l'ancien nom du service : repris à la lecture.
      const legacy = await KeyringSecretStore.create(LEGACY_SECRET_SERVICE);
      manager = createSecretManager({ keyring: new LegacyFallbackSecretStore(store, legacy) });
    } catch (err) {
      const reason = err instanceof SecretStoreError ? err.message : 'Trousseau du système indisponible.';
      console.warn(`[secrets] ${reason} Les mots de passe seront conservés en mémoire pour cette session uniquement.`);
      manager = createSecretManager({ keyring: null, keyringError: reason });
    }
  }
  getRuntime().secretStoreKind = manager.kind;
  return manager;
}

/** Gestionnaire de secrets (sonde du coffre au premier appel). */
export function getSecretManager(): Promise<SecretManager> {
  const h = holder();
  if (!h.promise) {
    h.promise = initialize().catch((err: unknown) => {
      h.promise = null;
      throw err;
    });
  }
  return h.promise;
}

/** À appeler au démarrage (instrumentation) pour sonder le coffre sans attendre la première requête. */
export async function initSecrets(): Promise<SecretBackendKind> {
  return (await getSecretManager()).kind;
}

/** Réservé aux tests : remplace (ou oublie, avec `null`) le gestionnaire courant. */
export function setSecretManagerForTests(manager: SecretManager | null): void {
  holder().promise = manager ? Promise.resolve(manager) : null;
  if (manager) getRuntime().secretStoreKind = manager.kind;
}
