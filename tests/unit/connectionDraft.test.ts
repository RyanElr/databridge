import { describe, expect, it } from 'vitest';
import {
  buildConnectionDraft,
  emptyConnectionForm,
  mapIssuesToFields,
  parseHosts,
  parseOptions,
  resolveSecretStorage,
  uriHasPassword,
  type ConnectionFormValues,
} from '@/lib/client/connectionDraft';
import { normalizeTestResult } from '@/lib/client/connections';
import { connectionDraftSchema } from '@/server/validation/connection';

const form = (over: Partial<ConnectionFormValues>): ConnectionFormValues => ({ ...emptyConnectionForm(), ...over });

describe('formulaire de connexion -> brouillon', () => {
  it('détecte un mot de passe dans une URI', () => {
    expect(uriHasPassword('mongodb://user:secret@localhost:27017')).toBe(true);
    expect(uriHasPassword('mongodb+srv://user@cluster.example.net')).toBe(false);
    expect(uriHasPassword('mongodb://localhost:27017/?a=b@c')).toBe(false);
    expect(uriHasPassword('mongodb://user:@localhost')).toBe(false);
  });

  it('découpe hôtes et options', () => {
    expect(parseHosts('a:1, b:2\n c:3 \n\n')).toEqual(['a:1', 'b:2', 'c:3']);
    expect(parseOptions('replicaSet=rs0\nretryWrites=true')).toEqual({
      options: { replicaSet: 'rs0', retryWrites: 'true' },
      error: null,
    });
    expect(parseOptions('novalue').error).toMatch(/key=value/);
    expect(parseOptions('a=1&a=2').error).toMatch(/deux fois/);
  });

  it('choisit le stockage du mot de passe', () => {
    expect(resolveSecretStorage(form({ password: '' }), true)).toBe('none');
    expect(resolveSecretStorage(form({ password: 'x', savePassword: true }), true)).toBe('keyring');
    expect(resolveSecretStorage(form({ password: 'x', savePassword: true }), false)).toBe('session');
    expect(resolveSecretStorage(form({ password: 'x', savePassword: false }), true)).toBe('session');
    expect(resolveSecretStorage(form({ uri: 'mongodb://u:p@h', savePassword: true }), true)).toBe('keyring');
  });

  it('produit un brouillon URI accepté par le schéma serveur', () => {
    const { draft, errors } = buildConnectionDraft(
      form({ name: ' Local ', uri: 'mongodb://localhost:27017', password: 'p', savePassword: true }),
      true,
    );
    expect(errors).toEqual({});
    expect(draft).toEqual({ mode: 'uri', name: 'Local', uri: 'mongodb://localhost:27017', password: 'p', secretStorage: 'keyring' });
    expect(connectionDraftSchema.safeParse(draft).success).toBe(true);
  });

  it('produit un brouillon par champs accepté par le schéma serveur', () => {
    const { draft, errors } = buildConnectionDraft(
      form({
        name: 'Cluster',
        mode: 'fields',
        scheme: 'mongodb',
        hosts: 'h1:27017\nh2:27017',
        username: 'app',
        password: 'pw',
        authSource: 'admin',
        authMechanism: 'SCRAM-SHA-256',
        tlsEnabled: true,
        caFile: '/etc/ca.pem',
        options: 'replicaSet=rs0',
      }),
      true,
    );
    expect(errors).toEqual({});
    expect(draft).toMatchObject({
      mode: 'fields',
      hosts: ['h1:27017', 'h2:27017'],
      tls: { enabled: true, caFile: '/etc/ca.pem' },
      options: { replicaSet: 'rs0' },
      authMechanism: 'SCRAM-SHA-256',
      secretStorage: 'session',
    });
    expect(connectionDraftSchema.safeParse(draft).success).toBe(true);
  });

  it('refuse localement les saisies incomplètes', () => {
    expect(buildConnectionDraft(form({ name: '', uri: '' }), true).errors).toMatchObject({ name: expect.any(String), uri: expect.any(String) });
    expect(buildConnectionDraft(form({ name: 'x', uri: 'http://x' }), true).errors.uri).toBeDefined();
    const srv = buildConnectionDraft(form({ name: 'x', mode: 'fields', scheme: 'mongodb+srv', hosts: 'a.net:27017' }), true);
    expect(srv.errors.hosts).toBeDefined();
    const noUser = buildConnectionDraft(form({ name: 'x', mode: 'fields', hosts: 'h', password: 'p' }), true);
    expect(noUser.errors.username).toBeDefined();
  });

  it('répartit les erreurs de validation de l’API', () => {
    const { fields, general } = mapIssuesToFields([
      { path: 'hosts.0', message: 'Hôte invalide' },
      { path: 'tlsCaFile', message: 'Chemin invalide' },
      { path: '', message: 'Autre' },
    ]);
    expect(fields).toEqual({ hosts: 'Hôte invalide', caFile: 'Chemin invalide' });
    expect(general).toEqual(['Autre']);
  });
});

describe('résultat de test de connexion', () => {
  it('normalise un échec (HTTP 200, success:false)', () => {
    expect(normalizeTestResult({ success: false, error: { code: 'AUTH_FAILED', message: 'Refusé', hint: 'Vérifier' } })).toEqual({
      ok: false,
      code: 'AUTH_FAILED',
      message: 'Refusé',
      hint: 'Vérifier',
    });
  });

  it('normalise un succès sans inventer de champ', () => {
    const r = normalizeTestResult({ success: true, latencyMs: 4, privileges: null, warnings: ['w'] });
    expect(r).toEqual({ ok: true, latencyMs: 4, warnings: ['w'] });
  });
});
