import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultDataDir, getDataDir, isInside } from '@/server/config/paths';
import { allowedHosts, buildCsp, isAllowedHost, isLoopbackHostname } from '@/server/http/localOrigin';
import { modeOf } from '@/server/security/fsPerms';
import { createOpTmpDir, opTmpDirPath, removeOpTmpDir, sweepOrphanTmpDirs, writeTempSecretFile } from '@/server/security/tempFiles';

describe('paths', () => {
  it('dossier par OS', () => {
    expect(defaultDataDir('darwin', {}, '/Users/x')).toBe('/Users/x/Library/Application Support/DataBridge');
    expect(defaultDataDir('linux', {}, '/home/x')).toBe('/home/x/.local/share/databridge');
    expect(defaultDataDir('linux', { XDG_DATA_HOME: '/data' }, '/home/x')).toBe('/data/databridge');
    expect(defaultDataDir('win32', { APPDATA: 'C:\\Users\\x\\AppData\\Roaming' }, 'C:\\Users\\x')).toBe(
      'C:\\Users\\x\\AppData\\Roaming\\DataBridge',
    );
  });

  it('surcharge DATABRIDGE_DATA_DIR (absolue uniquement)', () => {
    expect(getDataDir({ DATABRIDGE_DATA_DIR: '/tmp/abc' })).toBe('/tmp/abc');
    expect(() => getDataDir({ DATABRIDGE_DATA_DIR: 'relatif' })).toThrow();
  });

  it('isInside', () => {
    expect(isInside('/a/b', '/a/b/c')).toBe(true);
    expect(isInside('/a/b', '/a/b')).toBe(false);
    expect(isInside('/a/b', '/a/b/../c')).toBe(false);
  });
});

describe('tempFiles', () => {
  it('dossier 0700, fichier 0600 exclusif, suppression et balayage', async () => {
    const dir = createOpTmpDir('op-tmp-0001');
    const file = await writeTempSecretFile(dir, 'tool.yaml', 'uri: "x"\n');
    if (process.platform !== 'win32') {
      expect(modeOf(dir)).toBe(0o700);
      expect(modeOf(file)).toBe(0o600);
    }
    await expect(writeTempSecretFile(dir, 'tool.yaml', 'autre')).rejects.toThrow();
    await expect(writeTempSecretFile(dir, '../evil', 'x')).rejects.toThrow();
    expect(() => opTmpDirPath('../x')).toThrow();

    createOpTmpDir('op-tmp-0002');
    const removed = await sweepOrphanTmpDirs(new Set(['op-tmp-0001']));
    expect(removed).toEqual(['op-tmp-0002']);
    expect(fs.existsSync(dir)).toBe(true);
    await removeOpTmpDir('op-tmp-0001');
    expect(fs.existsSync(dir)).toBe(false);
    expect(path.basename(dir)).toBe('op-tmp-0001');
  });
});

describe('localOrigin', () => {
  it('hôtes autorisés', () => {
    expect(allowedHosts(4999)).toEqual(['127.0.0.1:4999', 'localhost:4999', '[::1]:4999']);
    expect(isAllowedHost('127.0.0.1:4999', 4999)).toBe(true);
    expect(isAllowedHost('127.0.0.1.nip.io:4999', 4999)).toBe(false);
    expect(isAllowedHost(null, 4999)).toBe(false);
  });

  it('HOSTNAME de bouclage', () => {
    for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]']) expect(isLoopbackHostname(h)).toBe(true);
    // Absent ou vide : le serveur autonome écouterait sur 0.0.0.0 -> refusé.
    for (const h of [undefined, '', ' ', '0.0.0.0', '192.168.1.2', 'mon-mac.local']) expect(isLoopbackHostname(h)).toBe(false);
  });

  it('CSP : nonce, pas d’unsafe-eval en production, frame-ancestors none', () => {
    const prod = buildCsp('abc', false, '127.0.0.1:4999');
    expect(prod).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic'");
    expect(prod).not.toContain('unsafe-eval');
    expect(prod).toContain("frame-ancestors 'none'");
    expect(prod).toContain("default-src 'self'");
    expect(buildCsp('abc', true, '127.0.0.1:4999')).toContain("'unsafe-eval'");
  });
});
