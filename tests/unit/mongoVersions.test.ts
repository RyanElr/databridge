import { describe, expect, it } from 'vitest';
import { checkVersionCompatibility, compareVersions, parseServerVersion, topologyFromHello } from '@/server/engines/mongodb/versions';

describe('versions', () => {
  it('parseServerVersion', () => {
    expect(parseServerVersion('8.0.4')).toEqual({ raw: '8.0.4', major: 8, minor: 0, patch: 4 });
    expect(parseServerVersion('7.0.12-ent')).toMatchObject({ major: 7, minor: 0, patch: 12 });
    expect(parseServerVersion('???')).toMatchObject({ major: 0 });
  });

  it('compareVersions', () => {
    expect(compareVersions(parseServerVersion('7.0.1'), parseServerVersion('8.0.0'))).toBe(-1);
    expect(compareVersions(parseServerVersion('8.0.1'), parseServerVersion('8.0.1'))).toBe(0);
  });

  it('topologie', () => {
    expect(topologyFromHello({ setName: 'rs0' })).toBe('replicaSet');
    expect(topologyFromHello({ msg: 'isdbgrid' })).toBe('sharded');
    expect(topologyFromHello({})).toBe('standalone');
  });

  it('compatibilité : régression majeure bloquante, saut de deux majeures en warn, time series < 5.0 bloquant', () => {
    const v = parseServerVersion;
    expect(checkVersionCompatibility(v('8.0.0'), v('7.0.0'))[0]?.status).toBe('fail');
    expect(checkVersionCompatibility(v('6.0.0'), v('8.0.0'))[0]?.status).toBe('warn');
    expect(checkVersionCompatibility(v('7.0.0'), v('8.0.0'))[0]?.status).toBe('pass');
    const ts = checkVersionCompatibility(v('4.4.0'), v('4.4.0'), { hasTimeseries: true });
    expect(ts.find((c) => c.id === 'version.timeseries')?.status).toBe('fail');
  });
});
