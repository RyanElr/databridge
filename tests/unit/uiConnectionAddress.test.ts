import { describe, expect, it } from 'vitest';
import { addressChanged, buildAddressPatch, formFromProfile } from '@/lib/client/connectionAddress';
import { connectionPatchSchema } from '@/server/validation/connection';
import type { ConnectionProfileDTO } from '@/server/types';

const profile: ConnectionProfileDTO = {
  id: 'c1',
  name: 'Local',
  engine: 'mongodb',
  mode: 'fields',
  scheme: 'mongodb',
  hosts: ['127.0.0.1:27017', '127.0.0.1:27018'],
  username: 'app',
  authSource: 'admin',
  authMechanism: 'SCRAM-SHA-256',
  tls: { enabled: false },
  options: { replicaSet: 'rs0' },
  secretStorage: 'session',
  hasSecret: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
} as ConnectionProfileDTO;

describe('adresse d’une connexion existante', () => {
  it('formulaire prérempli depuis le profil, sans mot de passe', () => {
    const f = formFromProfile(profile);
    expect(f.hosts).toBe('127.0.0.1:27017\n127.0.0.1:27018');
    expect(f.options).toBe('replicaSet=rs0');
    expect(f.password).toBe('');
    expect(f.authMechanism).toBe('SCRAM-SHA-256');
    expect(addressChanged(f, { ...f, name: 'other' })).toBe(false);
    expect(addressChanged(f, { ...f, hosts: '127.0.0.1:27019' })).toBe(true);
  });

  it('sans nouveau mot de passe : secretStorage absent (le mot de passe enregistré est conservé) et corps accepté par le serveur', () => {
    const f = { ...formFromProfile(profile), hosts: '127.0.0.1:27019' };
    const { patch } = buildAddressPatch(f, true);
    expect(patch).not.toBeNull();
    expect(patch && 'secretStorage' in patch).toBe(false);
    const parsed = connectionPatchSchema.safeParse(patch);
    expect(parsed.success).toBe(true);
  });

  it('avec un nouveau mot de passe : stockage demandé et corps valide', () => {
    const f = { ...formFromProfile(profile), password: 'pw', savePassword: false };
    const { patch } = buildAddressPatch(f, true);
    expect(patch?.secretStorage).toBe('session');
    expect(connectionPatchSchema.safeParse(patch).success).toBe(true);
  });

  it('mode URI', () => {
    const f = { ...formFromProfile(profile), mode: 'uri' as const, uri: 'mongodb://app@127.0.0.1:27017/?replicaSet=rs0' };
    const { patch } = buildAddressPatch(f, true);
    expect(patch?.mode).toBe('uri');
    expect(connectionPatchSchema.safeParse(patch).success).toBe(true);
  });

  it('erreurs locales : aucun hôte', () => {
    const { patch, errors } = buildAddressPatch({ ...formFromProfile(profile), hosts: '' }, true);
    expect(patch).toBeNull();
    expect(errors.hosts).toBeTruthy();
  });
});
