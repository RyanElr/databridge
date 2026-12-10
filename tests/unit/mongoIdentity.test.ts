import { describe, expect, it } from 'vitest';
import {
  checkSamePhysicalDatabase,
  compareIdentities,
  identityFromHello,
  normalizeAddress,
  resolveHosts,
  splitHostPort,
} from '@/server/engines/mongodb/identity';
import type { ServerIdentity } from '@/server/types';

const id = (over: Partial<ServerIdentity>): ServerIdentity => ({
  setName: 'rs0',
  hosts: [],
  me: null,
  primary: null,
  processId: 'a'.repeat(24),
  electionId: '7fffffff0000000000000001',
  isMongos: false,
  resolvedHosts: ['10.0.0.1:27017'],
  capturedAt: '2026-12-10T00:00:00.000Z',
  ...over,
});

describe('normalisation des adresses', () => {
  it('ramène le bouclage IPv4/IPv6 à 127.0.0.1', () => {
    expect(normalizeAddress('127.0.0.1', 27017)).toBe('127.0.0.1:27017');
    expect(normalizeAddress('127.0.1.1', 1)).toBe('127.0.0.1:1');
    expect(normalizeAddress('::1', 27017)).toBe('127.0.0.1:27017');
    expect(normalizeAddress('::ffff:10.1.2.3', 5)).toBe('10.1.2.3:5');
    expect(normalizeAddress('2001:db8::1', 27017)).toBe('[2001:db8::1]:27017');
  });

  it('splitHostPort', () => {
    expect(splitHostPort('Example.COM:27018')).toEqual({ host: 'example.com', port: 27018 });
    expect(splitHostPort('[::1]:27019')).toEqual({ host: '::1', port: 27019 });
    expect(splitHostPort('host')).toEqual({ host: 'host', port: 27017 });
  });

  it('résout localhost et 127.0.0.1 vers la même adresse normalisée', async () => {
    const lookup = async (h: string) => (h === 'localhost' ? ['::1', '127.0.0.1'] : ['10.0.0.9']);
    expect(await resolveHosts(['localhost:4000'], lookup)).toEqual(['127.0.0.1:4000']);
    expect(await resolveHosts(['127.0.0.1:4000'], lookup)).toEqual(['127.0.0.1:4000']);
    expect(await resolveHosts(['db.example:1', 'x:2'], async () => Promise.reject(new Error('ENOTFOUND')))).toEqual([]);
  });

  it('identityFromHello : hôtes du replica set, sinon hôtes d’amorçage', async () => {
    const lookup = async () => ['192.0.2.10'];
    const rs = await identityFromHello(
      { setName: 'rs0', hosts: ['b:2', 'a:1'], me: 'a:1', topologyVersion: { processId: 'ABC' }, electionId: 'EF' },
      { scheme: 'mongodb', seedHosts: ['ignored:9'], lookup },
    );
    expect(rs.hosts).toEqual(['a:1', 'b:2']);
    expect(rs.processId).toBe('abc');
    expect(rs.resolvedHosts).toEqual(['192.0.2.10:1', '192.0.2.10:2']);
    const standalone = await identityFromHello({}, { scheme: 'mongodb', seedHosts: ['srv:27017'], lookup });
    expect(standalone.setName).toBeNull();
    expect(standalone.resolvedHosts).toEqual(['192.0.2.10:27017']);
    const mongos = await identityFromHello({ msg: 'isdbgrid' }, { scheme: 'mongodb', seedHosts: [], lookup });
    expect(mongos.isMongos).toBe(true);
  });
});

describe('compareIdentities', () => {
  it('même processId : même serveur', () => {
    expect(compareIdentities(id({}), id({ resolvedHosts: ['10.9.9.9:1'] }))).toBe('same');
  });

  it('même setName et hôtes communs : même serveur', () => {
    expect(compareIdentities(id({ processId: 'b'.repeat(24) }), id({}))).toBe('same');
  });

  it('même setName, même electionId (mandat 1), hôtes disjoints, processus différents : différents', () => {
    const a = id({ resolvedHosts: ['127.0.0.1:1000'] });
    const b = id({ processId: 'c'.repeat(24), resolvedHosts: ['127.0.0.1:2000'] });
    expect(compareIdentities(a, b)).toBe('different');
  });

  it('setName différents : différents', () => {
    expect(compareIdentities(id({ processId: null }), id({ setName: 'rs1', processId: null }))).toBe('different');
  });

  it('topologies différentes : différents', () => {
    expect(compareIdentities(id({}), id({ setName: null, processId: 'd'.repeat(24), resolvedHosts: ['10.0.0.2:1'] }))).toBe('different');
  });

  it('deux mongos distincts : non prouvé (même cluster possible)', () => {
    const a = id({ setName: null, isMongos: true, resolvedHosts: ['10.0.0.1:1'] });
    const b = id({ setName: null, isMongos: true, processId: 'e'.repeat(24), resolvedHosts: ['10.0.0.2:1'] });
    expect(compareIdentities(a, b)).toBe('unknown');
  });

  it('identités incomplètes : inconnu', () => {
    expect(compareIdentities(id({ processId: null, resolvedHosts: [] }), id({ processId: null, resolvedHosts: ['x:1'] }))).toBe('unknown');
  });
});

describe('checkSamePhysicalDatabase', () => {
  const a = id({});
  const other = id({ setName: 'autre', processId: 'f'.repeat(24), resolvedHosts: ['10.1.1.1:1'] });
  const unknown = id({ setName: null, isMongos: true, processId: null, resolvedHosts: [] });
  const unknown2 = id({ setName: null, isMongos: true, processId: null, resolvedHosts: ['10.1.1.1:1'] });

  it('même base, même serveur : refusé', () => {
    expect(checkSamePhysicalDatabase({ identity: a, db: 'x' }, { identity: a, db: 'x' }).blocked).toBe(true);
  });
  it('même base, serveurs non prouvés différents : refusé', () => {
    const r = checkSamePhysicalDatabase({ identity: unknown, db: 'x' }, { identity: unknown2, db: 'x' });
    expect(r.servers).toBe('unknown');
    expect(r.blocked).toBe(true);
  });
  it('même base, serveurs différents : autorisé', () => {
    expect(checkSamePhysicalDatabase({ identity: a, db: 'x' }, { identity: other, db: 'x' }).blocked).toBe(false);
  });
  it('même cluster, autre nom de base : autorisé', () => {
    expect(checkSamePhysicalDatabase({ identity: a, db: 'x' }, { identity: a, db: 'y' }).blocked).toBe(false);
  });
});
