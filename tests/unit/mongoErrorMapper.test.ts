import { afterEach, describe, expect, it } from 'vitest';
import { mapMongoError, toConnectionApiError } from '@/server/engines/mongodb/errorMapper';
import { MissingSecretError } from '@/server/engines/mongodb/uri';
import { ApiError } from '@/server/http/apiErrors';
import { clearRegisteredSecrets, registerSecret } from '@/server/security/redact';

const PWD = `p@ss:w/rd%#?&"'\\ é`;

function err(name: string, message: string, extra: Record<string, unknown> = {}): Error {
  const e = new Error(message);
  e.name = name;
  Object.assign(e, extra);
  return e;
}

function selectionError(inner: Error): Error {
  return err('MongoServerSelectionError', 'Server selection timed out after 8000 ms', {
    reason: { servers: new Map([['h:1', { error: inner }]]) },
  });
}

afterEach(() => clearRegisteredSecrets());

describe('mapMongoError', () => {
  it('authentification (code 18)', () => {
    const m = mapMongoError(err('MongoServerError', 'Authentication failed.', { code: 18, codeName: 'AuthenticationFailed' }));
    expect(m.code).toBe('AUTH_FAILED');
    expect(m.message).toMatch(/^Échec de l’authentification/);
    expect(m.hint).toMatch(/authSource/);
  });

  it('authentification Atlas (« bad auth »)', () => {
    expect(mapMongoError(err('MongoServerError', 'bad auth : authentication failed', { code: 8000 })).code).toBe('AUTH_FAILED');
  });

  it('droits insuffisants (code 13)', () => {
    expect(mapMongoError(err('MongoServerError', 'not authorized on x to execute command', { code: 13 })).code).toBe('NOT_AUTHORIZED');
  });

  it('DNS : querySrv ENOTFOUND et getaddrinfo', () => {
    expect(mapMongoError(err('Error', 'querySrv ENOTFOUND _mongodb._tcp.cluster0.example.net', { code: 'ENOTFOUND' })).code).toBe(
      'DNS_ERROR',
    );
    expect(mapMongoError(selectionError(err('MongoNetworkError', 'getaddrinfo ENOTFOUND nowhere.invalid'))).code).toBe('DNS_ERROR');
  });

  it('connexion refusée (dans reason.servers)', () => {
    const inner = err('MongoNetworkError', 'connect ECONNREFUSED 127.0.0.1:1', { cause: err('Error', 'x', { code: 'ECONNREFUSED' }) });
    expect(mapMongoError(selectionError(inner)).code).toBe('CONNECTION_REFUSED');
  });

  it('TLS : certificat', () => {
    const inner = err('MongoNetworkError', 'self-signed certificate in certificate chain', { code: 'SELF_SIGNED_CERT_IN_CHAIN' });
    expect(mapMongoError(selectionError(inner)).code).toBe('TLS_ERROR');
  });

  it('délai : générique hors Atlas, liste d’accès IP sur Atlas', () => {
    const e = err('MongoServerSelectionError', 'Server selection timed out after 8000 ms');
    expect(mapMongoError(e).code).toBe('TIMEOUT');
    const atlas = mapMongoError(e, { atlas: true });
    expect(atlas.code).toBe('ATLAS_IP_ACCESS_LIST');
    expect(atlas.hint).toMatch(/Network Access/);
    const reset = selectionError(err('MongoNetworkError', 'read ECONNRESET', { code: 'ECONNRESET' }));
    expect(mapMongoError(reset, { atlas: true }).code).toBe('ATLAS_IP_ACCESS_LIST');
  });

  it('URI invalide', () => {
    expect(mapMongoError(err('MongoParseError', 'Invalid scheme')).code).toBe('INVALID_CONFIGURATION');
  });

  it('erreur inconnue : message générique', () => {
    const m = mapMongoError('boum');
    expect(m.code).toBe('CONNECTION_FAILED');
    expect(m.status).toBe(502);
  });

  it('le détail technique ne contient jamais le mot de passe', () => {
    registerSecret(PWD);
    const m = mapMongoError(
      err('MongoServerError', `Authentication failed for mongodb://u:${encodeURIComponent(PWD)}@h:1 password=${PWD}`, { code: 18 }),
    );
    const all = JSON.stringify(m);
    expect(all.includes(PWD)).toBe(false);
    expect(all.includes(encodeURIComponent(PWD))).toBe(false);
    expect(m.detail).toContain('****');
  });

  it('même sans enregistrement préalable, une URI avec mot de passe est masquée', () => {
    const m = mapMongoError(err('MongoParseError', 'bad uri mongodb://u:topsecret@h:1/'));
    expect(m.detail?.includes('topsecret')).toBe(false);
  });
});

describe('toConnectionApiError', () => {
  it('renvoie une ApiError avec code et indice, sans pile', () => {
    const api = toConnectionApiError(err('MongoServerError', 'Authentication failed.', { code: 18 }));
    expect(api).toBeInstanceOf(ApiError);
    expect(api.code).toBe('AUTH_FAILED');
    expect(api.status).toBe(502);
    expect(api.details).toMatchObject({ hint: expect.any(String) });
  });

  it('laisse passer une ApiError existante', () => {
    const e = new MissingSecretError();
    expect(toConnectionApiError(e)).toBe(e);
  });
});
