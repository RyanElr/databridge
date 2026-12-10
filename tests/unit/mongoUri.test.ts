import { describe, expect, it } from 'vitest';
import {
  buildClientConfig,
  buildMongoUri,
  decodeCredential,
  draftToProfile,
  isAtlasHost,
  parseMongoUri,
  requiresPassword,
  type UriFields,
} from '@/server/engines/mongodb/uri';
import { uriContainsPassword } from '@/server/security/redact';
import { connectionDraftSchema } from '@/server/validation/connection';

const PWD = `p@ss:w/rd%#?&"'\\ é`;

const base: UriFields = {
  scheme: 'mongodb',
  hosts: ['db1.example.com:27017', 'db2.example.com:27018'],
  username: 'admin',
  authSource: 'admin',
  tls: { enabled: true },
  options: { replicaSet: 'rs0' },
};

describe('buildMongoUri', () => {
  it('sans mot de passe : utilisateur seul, aucune partie secrète', () => {
    const uri = buildMongoUri(base, null);
    expect(uri).toBe('mongodb://admin@db1.example.com:27017,db2.example.com:27018/?authSource=admin&tls=true&replicaSet=rs0');
    expect(uriContainsPassword(uri)).toBe(false);
  });

  it('avec mot de passe : encodage encodeURIComponent, relu à l’identique', () => {
    const uri = buildMongoUri(base, PWD);
    expect(uri).toContain(`admin:${encodeURIComponent(PWD)}@db1.example.com`);
    expect(uri.includes(PWD)).toBe(false);
    const back = parseMongoUri(uri);
    expect(back.password).toBe(PWD);
    expect(back.username).toBe('admin');
    expect(back.hosts).toEqual(base.hosts);
  });

  it('encode aussi un utilisateur à caractères spéciaux', () => {
    const uri = buildMongoUri({ ...base, username: 'jean@dupont:x' }, 'a');
    expect(parseMongoUri(uri).username).toBe('jean@dupont:x');
  });

  it('mongodb+srv : TLS implicite, tls=false explicite si désactivé', () => {
    const srv: UriFields = { scheme: 'mongodb+srv', hosts: ['cluster0.example.net'], tls: { enabled: true }, options: {} };
    expect(buildMongoUri(srv, null)).toBe('mongodb+srv://cluster0.example.net/?tls=true');
    expect(buildMongoUri({ ...srv, tls: { enabled: false } }, null)).toBe('mongodb+srv://cluster0.example.net/?tls=false');
  });

  it('refuse un mot de passe sans utilisateur', () => {
    expect(() => buildMongoUri({ ...base, username: undefined }, 'x')).toThrow(/nom d’utilisateur est obligatoire avec un mot de passe/);
  });

  it('n’émet pas authMechanism=DEFAULT et ajoute tlsCAFile', () => {
    const uri = buildMongoUri({ ...base, authMechanism: 'DEFAULT', tls: { enabled: true, caFile: '/etc/ca.pem' } }, null);
    expect(uri).not.toContain('authMechanism');
    expect(uri).toContain('tlsCAFile=%2Fetc%2Fca.pem');
  });
});

describe('parseMongoUri', () => {
  it('mot de passe NON encodé contenant @ : / ? # % & " \' \\ espace é', () => {
    const p = parseMongoUri(`mongodb://user:${PWD}@localhost:27017/madb?replicaSet=rs0`);
    expect(p.username).toBe('user');
    expect(p.password).toBe(PWD);
    expect(p.hosts).toEqual(['localhost:27017']);
    expect(p.defaultDb).toBe('madb');
    expect(p.options).toEqual({ replicaSet: 'rs0' });
  });

  it('URI mongodb+srv (forme Atlas)', () => {
    const p = parseMongoUri('mongodb+srv://u:p%40ss@cluster0.example.net/?retryWrites=true&w=majority&appName=Cluster0');
    expect(p.scheme).toBe('mongodb+srv');
    expect(p.password).toBe('p@ss');
    expect(p.hosts).toEqual(['cluster0.example.net']);
    expect(p.options.appName).toBe('Cluster0');
  });

  it('IPv6 et hôtes multiples', () => {
    expect(parseMongoUri('mongodb://[::1]:27017,127.0.0.1:27018/').hosts).toEqual(['[::1]:27017', '127.0.0.1:27018']);
  });

  it('refuse un schéma inconnu, un srv avec port ou plusieurs hôtes', () => {
    expect(() => parseMongoUri('postgres://x@y/')).toThrow();
    expect(() => parseMongoUri('mongodb+srv://h.example.com:27017/')).toThrow(/mongodb\+srv : aucun port autorisé/);
    expect(() => parseMongoUri('mongodb+srv://a.example.com,b.example.com/')).toThrow(/un seul hôte exactement/);
    expect(() => parseMongoUri('mongodb://user:pass@/')).toThrow();
  });

  it('decodeCredential : décode l’encodé, garde le brut', () => {
    expect(decodeCredential('p%40ss')).toBe('p@ss');
    expect(decodeCredential('100%')).toBe('100%');
    expect(decodeCredential('a@b%41')).toBe('a@b%41');
  });
});

describe('draftToProfile', () => {
  it('mode URI : mot de passe extrait, authSource issu du chemin, options TLS extraites', () => {
    const draft = connectionDraftSchema.parse({
      mode: 'uri',
      name: 'Prod',
      uri: `mongodb://admin:${encodeURIComponent(PWD)}@h1:27017,h2:27017/compta?replicaSet=rs0&tls=true&tlsCAFile=%2Fca.pem`,
    });
    const { fields, password } = draftToProfile(draft);
    expect(password).toBe(PWD);
    expect(fields.authSource).toBe('compta');
    expect(fields.tls).toEqual({ enabled: true, caFile: '/ca.pem' });
    expect(fields.options).toEqual({ replicaSet: 'rs0' });
    expect(fields.secretStorage).toBe('keyring');
    expect(fields.uriWithoutPassword).toBe('mongodb://admin@h1:27017,h2:27017/?authSource=compta&tls=true&tlsCAFile=%2Fca.pem&replicaSet=rs0');
    expect(JSON.stringify(fields).includes(encodeURIComponent(PWD))).toBe(false);
  });

  it('mode URI : le champ mot de passe prime sur celui de l’URI', () => {
    const draft = connectionDraftSchema.parse({ mode: 'uri', name: 'x', uri: 'mongodb://u:old@h:1/', password: 'new' });
    expect(draftToProfile(draft).password).toBe('new');
  });

  it('mode URI : refuse les options sensibles ou affaiblissant TLS', () => {
    for (const opt of ['tlsInsecure=true', 'tlsAllowInvalidCertificates=true', 'password=x', 'authMechanismProperties=AWS_SESSION_TOKEN:x']) {
      const draft = connectionDraftSchema.parse({ mode: 'uri', name: 'x', uri: `mongodb://h:27017/?${opt}` });
      expect(() => draftToProfile(draft), opt).toThrow(expect.objectContaining({ code: 'INVALID_URI', message: expect.stringMatching(/^Option d’URI refusée \(/) }));
    }
  });

  it('mode champs : URI sans mot de passe construite', () => {
    const draft = connectionDraftSchema.parse({
      mode: 'fields',
      name: 'Local',
      scheme: 'mongodb',
      hosts: ['localhost:27017'],
      username: 'u',
      tls: { enabled: false },
      password: PWD,
      secretStorage: 'session',
    });
    const { fields, password } = draftToProfile(draft);
    expect(password).toBe(PWD);
    expect(fields.uriWithoutPassword).toBe('mongodb://u@localhost:27017/');
    expect(fields.mode).toBe('fields');
  });
});

describe('buildClientConfig', () => {
  it('URI du pilote sans identifiants ; mot de passe uniquement dans options.auth', () => {
    const cfg = buildClientConfig(base, { password: PWD });
    expect(cfg.uri).toBe('mongodb://db1.example.com:27017,db2.example.com:27018/?authSource=admin&tls=true&replicaSet=rs0');
    expect(cfg.options.auth).toEqual({ username: 'admin', password: PWD });
    expect(cfg.options.appName).toBe('databridge');
    expect(cfg.options.serverSelectionTimeoutMS).toBe(8000);
    expect(cfg.options.retryWrites).toBe(false);
    const { auth: _auth, ...rest } = cfg.options;
    expect(JSON.stringify(rest).includes(PWD)).toBe(false);
  });

  it('les options du profil priment sur les valeurs par défaut', () => {
    const cfg = buildClientConfig({ ...base, options: { appName: 'perso', serverSelectionTimeoutMS: '2000' } }, { password: 'x' });
    expect(cfg.options.appName).toBeUndefined();
    expect(cfg.options.serverSelectionTimeoutMS).toBeUndefined();
    expect(cfg.uri).toContain('appName=perso');
  });

  it('mot de passe requis pour SCRAM, pas pour X.509 ni sans utilisateur', () => {
    expect(() => buildClientConfig(base, null)).toThrow(expect.objectContaining({ code: 'SECRET_REQUIRED' }));
    expect(requiresPassword({ username: 'CN=x', authMechanism: 'MONGODB-X509' })).toBe(false);
    expect(() => buildClientConfig({ ...base, username: 'CN=x', authMechanism: 'MONGODB-X509' }, null)).not.toThrow();
    expect(() => buildClientConfig({ ...base, username: undefined }, null)).not.toThrow();
  });

  it('détecte Atlas', () => {
    expect(isAtlasHost(['cluster0.abcde.mongodb.net'])).toBe(true);
    expect(isAtlasHost(['ac-xyz-shard-00-00.abcde.mongodb.net:27017'])).toBe(true);
    expect(isAtlasHost(['mongodb.example.com:27017'])).toBe(false);
  });
});
