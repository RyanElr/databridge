import { describe, expect, it } from 'vitest';
import { installHints } from '@/server/process/installHints';
import {
  candidateDirs,
  compareVersions,
  isSupportedVersion,
  locateTool,
  locateTools,
  parseToolVersion,
} from '@/server/process/toolLocator';

describe('toolLocator : ordre de recherche', () => {
  it('macOS : réglage, variable, PATH (absolus seulement, sans doublon), dossiers usuels', () => {
    const dirs = candidateDirs({
      platform: 'darwin',
      toolsDir: '/reglage/bin',
      env: { DATABRIDGE_TOOLS_DIR: '/env/bin', PATH: '/usr/bin::.:relatif/bin:/opt/homebrew/bin:/env/bin' },
    });
    expect(dirs).toEqual([
      { dir: '/reglage/bin', origin: 'settings' },
      { dir: '/env/bin', origin: 'env' },
      { dir: '/usr/bin', origin: 'path' },
      { dir: '/opt/homebrew/bin', origin: 'path' },
      { dir: '/usr/local/bin', origin: 'default' },
    ]);
  });

  it('Linux : dossiers usuels /usr/bin et /usr/local/bin', () => {
    const dirs = candidateDirs({ platform: 'linux', env: {} }).map((d) => d.dir);
    expect(dirs).toEqual(['/usr/bin', '/usr/local/bin']);
  });

  it('Windows : clé Path, séparateur ;, guillemets, insensible à la casse, Program Files', () => {
    const dirs = candidateDirs({
      platform: 'win32',
      env: { Path: 'C:\\Windows\\system32;"C:\\Tools\\Mongo";relatif;c:\\windows\\SYSTEM32', ProgramFiles: 'D:\\PF' },
    }).map((d) => d.dir);
    expect(dirs).toEqual([
      'C:\\Windows\\system32',
      'C:\\Tools\\Mongo',
      'C:\\Program Files\\MongoDB\\Tools\\100\\bin',
      'D:\\PF\\MongoDB\\Tools\\100\\bin',
    ]);
  });

  it('ignore un réglage ou une variable relatifs', () => {
    const dirs = candidateDirs({ platform: 'linux', toolsDir: 'bin', env: { DATABRIDGE_TOOLS_DIR: './x' } });
    expect(dirs.every((d) => d.origin === 'default')).toBe(true);
  });
});

describe('toolLocator : versions', () => {
  it('lit la version de la sortie réelle de --version', () => {
    expect(parseToolVersion('mongodump version: 100.16.1\ngit version: bbe4099\nGo version: go1.25.9')).toBe('100.16.1');
    expect(parseToolVersion('mongorestore version: r100.9.4')).toBe('100.9.4');
    expect(parseToolVersion('rien')).toBeNull();
  });

  it('compare numériquement et impose 100.9 au minimum', () => {
    expect(compareVersions('100.10.0', '100.9.0')).toBeGreaterThan(0);
    expect(compareVersions('100.9.0', '100.9')).toBe(0);
    expect(isSupportedVersion('100.8.9')).toBe(false);
    expect(isSupportedVersion('100.9.0')).toBe(true);
    expect(isSupportedVersion('100.16.1')).toBe(true);
  });
});

describe('toolLocator : validation des candidats', () => {
  const exists = (set: string[]) => async (p: string) => set.includes(p);

  it('retient le premier candidat valide et ignore les trop anciens', async () => {
    const r = await locateTool('mongodump', {
      platform: 'linux',
      toolsDir: '/old',
      env: { PATH: '/good' },
      isExecutable: exists(['/old/mongodump', '/good/mongodump']),
      runVersion: async (exe) => (exe.startsWith('/old') ? 'mongodump version: 100.7.0' : 'mongodump version: 100.16.1'),
    });
    expect(r).toEqual({ ok: true, info: { name: 'mongodump', path: '/good/mongodump', version: '100.16.1', origin: 'path' } });
  });

  it('Windows : suffixe .exe', async () => {
    const r = await locateTool('mongorestore', {
      platform: 'win32',
      env: { Path: 'C:\\T' },
      isExecutable: exists(['C:\\T\\mongorestore.exe']),
      runVersion: async () => 'mongorestore version: 100.12.0',
    });
    expect(r.ok && r.info.path).toBe('C:\\T\\mongorestore.exe');
  });

  it('diagnostic : trop ancien, illisible, introuvable, avec instructions', async () => {
    const old = await locateTool('mongodump', {
      platform: 'linux',
      env: { PATH: '/a' },
      isExecutable: exists(['/a/mongodump']),
      runVersion: async () => 'mongodump version: 100.5.0',
    });
    expect(!old.ok && old.problem.code).toBe('VERSION_TOO_OLD');
    const broken = await locateTool('mongodump', {
      platform: 'linux',
      env: { PATH: '/a' },
      isExecutable: exists(['/a/mongodump']),
      runVersion: async () => {
        throw new Error('crash mongodb://u:secretpw@h');
      },
    });
    expect(!broken.ok && broken.problem.code).toBe('VERSION_UNREADABLE');
    expect(JSON.stringify(broken)).not.toContain('secretpw');
    const status = await locateTools({ platform: 'darwin', env: {}, isExecutable: async () => false });
    expect(status.ok).toBe(false);
    expect(status.problems.map((p) => p.code)).toEqual(['NOT_FOUND', 'NOT_FOUND']);
    expect(status.hints.platform).toBe('macos');
    expect(status.minVersion).toBe('100.9.0');
  });
});

describe('installHints', () => {
  it('donne des instructions par OS', () => {
    expect(installHints('darwin').steps.join(' ')).toContain('brew install mongodb-database-tools');
    expect(installHints('darwin').steps[0]).toMatch(/archive macOS/);
    expect(installHints('win32').commands.join(' ')).toContain('winget install MongoDB.DatabaseTools');
    expect(installHints('linux').steps.join(' ')).toMatch(/\.deb.*\.rpm/);
  });
});
