import { afterEach, describe, expect, it } from 'vitest';
import { getRuntime, resetRuntimeForTests } from '@/server/runtime';
import {
  createSecretManager,
  getSecretManager,
  secretStoreModeFromEnv,
  SessionSecretStore,
  setSecretManagerForTests,
  type SecretStore,
} from '@/server/secrets';
import { clearRegisteredSecrets, redact } from '@/server/security/redact';

const PWD = `p@ss:w/rd%#?&"'\\ é`;

/** Faux coffre : jamais le vrai trousseau de l'utilisateur. */
function fakeKeyring(): SecretStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    kind: 'keyring',
    values,
    get: async (a) => values.get(a) ?? null,
    set: async (a, v) => void values.set(a, v),
    delete: async (a) => values.delete(a),
  };
}

afterEach(() => {
  setSecretManagerForTests(null);
  resetRuntimeForTests();
  clearRegisteredSecrets();
});

describe('choix du magasin', () => {
  it('sous Vitest, le coffre réel n’est jamais sondé par défaut', () => {
    expect(secretStoreModeFromEnv({ VITEST: 'true' })).toBe('session');
    expect(secretStoreModeFromEnv({ VITEST: 'true', DATABRIDGE_SECRET_STORE: 'keyring' })).toBe('probe');
    expect(secretStoreModeFromEnv({ DATABRIDGE_SECRET_STORE: 'session' })).toBe('session');
    expect(secretStoreModeFromEnv({})).toBe('probe');
    expect(secretStoreModeFromEnv(process.env)).toBe('session');
  });

  it('getSecretManager sous Vitest : magasin de session, runtime renseigné', async () => {
    const m = await getSecretManager();
    expect(m.kind).toBe('session');
    expect(m.keyringAvailable).toBe(false);
    expect(getRuntime().secretStoreKind).toBe('session');
  });
});

describe('SecretManager avec coffre disponible', () => {
  it('enregistre dans le coffre, relit, et masque le secret dans redact()', async () => {
    const keyring = fakeKeyring();
    const m = createSecretManager({ keyring });
    expect(m.kind).toBe('keyring');
    expect(await m.save('conn-0001', PWD, 'keyring')).toBe('keyring');
    expect(keyring.values.get('conn-0001')).toBe(PWD);
    expect(await m.load({ id: 'conn-0001', secretStorage: 'keyring' })).toEqual({ password: PWD });
    expect(await m.has({ id: 'conn-0001', secretStorage: 'keyring' })).toBe(true);
    expect(redact(`erreur ${PWD} ${encodeURIComponent(PWD)}`)).toBe('erreur **** ****');
  });

  it('stockage « none » : rien n’est lu', async () => {
    const keyring = fakeKeyring();
    const m = createSecretManager({ keyring });
    await m.save('conn-0002', 'x', 'keyring');
    expect(await m.load({ id: 'conn-0002', secretStorage: 'none' })).toBeNull();
    expect(await m.has({ id: 'conn-0002', secretStorage: 'none' })).toBe(false);
  });

  it('déplacement coffre -> session -> coffre -> aucun', async () => {
    const keyring = fakeKeyring();
    const session = new SessionSecretStore();
    const m = createSecretManager({ keyring, session });
    await m.save('conn-0003', PWD, 'keyring');
    expect(await m.move({ id: 'conn-0003', secretStorage: 'keyring' }, 'session')).toBe('session');
    expect(keyring.values.has('conn-0003')).toBe(false);
    expect(await session.get('conn-0003')).toBe(PWD);
    expect(await m.move({ id: 'conn-0003', secretStorage: 'session' }, 'keyring')).toBe('keyring');
    expect(await session.get('conn-0003')).toBeNull();
    expect(keyring.values.get('conn-0003')).toBe(PWD);
    expect(await m.move({ id: 'conn-0003', secretStorage: 'keyring' }, 'none')).toBe('none');
    expect(keyring.values.size).toBe(0);
    expect(await m.has({ id: 'conn-0003', secretStorage: 'keyring' })).toBe(false);
  });

  it('forget efface coffre, cache et session', async () => {
    const keyring = fakeKeyring();
    const m = createSecretManager({ keyring });
    await m.save('conn-0004', 'a', 'keyring');
    await m.forget('conn-0004');
    expect(await m.load({ id: 'conn-0004', secretStorage: 'keyring' })).toBeNull();
  });

  it('coffre en erreur : has() renvoie false sans lever', async () => {
    const broken: SecretStore = {
      kind: 'keyring',
      get: async () => Promise.reject(new Error('verrouillé')),
      set: async () => {},
      delete: async () => false,
    };
    const m = createSecretManager({ keyring: broken });
    expect(await m.has({ id: 'conn-0005', secretStorage: 'keyring' })).toBe(false);
  });

  it('refuse un identifiant de compte arbitraire', async () => {
    const m = createSecretManager({ keyring: null });
    await expect(m.save('../../etc', 'x', 'session')).rejects.toThrow(/Identifiant de secret invalide/);
  });
});

describe('SecretManager sans coffre (repli session)', () => {
  it('une demande « coffre » est servie en session et signalée', async () => {
    const m = createSecretManager({ keyring: null, keyringError: 'Coffre absent.' });
    expect(m.kind).toBe('session');
    expect(m.keyringError).toBe('Coffre absent.');
    expect(await m.save('conn-0006', PWD, 'keyring')).toBe('session');
    // Un profil marqué « keyring » reste lisible pendant la session.
    expect(await m.load({ id: 'conn-0006', secretStorage: 'keyring' })).toEqual({ password: PWD });
  });

  it('setSecretManagerForTests renseigne le runtime', () => {
    setSecretManagerForTests(createSecretManager({ keyring: fakeKeyring() }));
    expect(getRuntime().secretStoreKind).toBe('keyring');
  });
});
