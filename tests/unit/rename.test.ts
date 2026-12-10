import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  defaultDesktopDataDir,
  legacyDesktopDataDir,
  resolveDefaultDesktopDataDir,
} from '../../electron/dataDir';
import { chooseDataDir, defaultDataDir, legacyDataDir, resolveDefaultDataDir } from '@/server/config/paths';
import { LegacyFallbackSecretStore, type SecretStore } from '@/server/secrets';
// @ts-expect-error module JavaScript sans types (script de construction)
import { neutralizeBuildRoot } from '../../scripts/standalone.mjs';
// @ts-expect-error module JavaScript sans types (script de publication)
import { signedConfig } from '../../scripts/ci-builder-config.mjs';
// @ts-expect-error module JavaScript sans types (script de publication)
import { checkArtifacts, findProblems, forbiddenNeedles } from '../../scripts/check-artifact-paths.mjs';

/**
 * Changement de nom de l'application : reprise NON DESTRUCTIVE des données existantes
 * (dossier de données, mots de passe du trousseau). Uniquement des dossiers temporaires et de
 * faux coffres : ni le vrai dossier de données ni le vrai trousseau ne sont touchés.
 */

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dbx-rename-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
let n = 0;
const freshHome = () => {
  const home = path.join(tmpRoot, `home-${n++}`);
  fs.mkdirSync(home, { recursive: true });
  return home;
};
const putHistory = (dir: string, content = 'x') => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'history.db'), content);
};
/** Contenu d'un dossier (chemins relatifs et contenus) : prouve que rien n'a bougé. */
const snapshot = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
};

describe('dossier de données : nouveau nom et reprise de l’ancien', () => {
  it('nouveau nom par système, ancien nom distinct', () => {
    expect(defaultDataDir('darwin', {}, '/Users/x')).toBe('/Users/x/Library/Application Support/DataBridge');
    expect(defaultDataDir('linux', {}, '/home/x')).toBe('/home/x/.local/share/databridge');
    expect(legacyDataDir('darwin', {}, '/Users/x')).toBe('/Users/x/Library/Application Support/SK DataBridge');
    expect(legacyDataDir('linux', { XDG_DATA_HOME: '/d' }, '/home/x')).toBe('/d/sk-databridge');
    expect(legacyDataDir('win32', { APPDATA: 'C:\\A' }, 'C:\\U')).toBe('C:\\A\\SK DataBridge');
  });

  it('installation neuve : nouveau dossier', () => {
    const home = freshHome();
    expect(resolveDefaultDataDir('linux', {}, home)).toBe(defaultDataDir('linux', {}, home));
    expect(fs.readdirSync(home)).toEqual([]); // rien n'est créé
  });

  it('ancien dossier avec données, nouveau absent : l’ancien est repris tel quel, sans rien déplacer', () => {
    const home = freshHome();
    const legacy = legacyDataDir('linux', {}, home);
    putHistory(legacy, 'historique');
    fs.mkdirSync(path.join(legacy, 'backups'));
    fs.writeFileSync(path.join(legacy, 'backups', 'op1.archive.gz'), 'archive');
    const before = snapshot(legacy);
    expect(resolveDefaultDataDir('linux', {}, home)).toBe(legacy);
    expect(chooseDataDir(defaultDataDir('linux', {}, home), legacy)).toEqual({ dir: legacy, legacy: true });
    expect(snapshot(legacy)).toEqual(before);
    expect(fs.existsSync(defaultDataDir('linux', {}, home))).toBe(false);
  });

  it('nouveau dossier présent mais vide (sans historique) : l’ancien reste prioritaire', () => {
    const home = freshHome();
    const legacy = legacyDataDir('darwin', {}, home);
    putHistory(legacy);
    fs.mkdirSync(path.join(defaultDataDir('darwin', {}, home), 'Electron'), { recursive: true });
    expect(resolveDefaultDataDir('darwin', {}, home)).toBe(legacy);
  });

  it('les deux contiennent des données : le nouveau gagne, l’ancien est conservé intact', () => {
    const home = freshHome();
    const legacy = legacyDataDir('linux', {}, home);
    putHistory(legacy, 'ancien');
    putHistory(defaultDataDir('linux', {}, home), 'nouveau');
    expect(resolveDefaultDataDir('linux', {}, home)).toBe(defaultDataDir('linux', {}, home));
    expect(fs.readFileSync(path.join(legacy, 'history.db'), 'utf8')).toBe('ancien');
  });

  it('un ancien dossier sans historique n’est pas repris', () => {
    const home = freshHome();
    fs.mkdirSync(legacyDataDir('linux', {}, home), { recursive: true });
    expect(resolveDefaultDataDir('linux', {}, home)).toBe(defaultDataDir('linux', {}, home));
  });

  it('application de bureau : mêmes dossiers et même choix que le serveur', () => {
    const cases: [NodeJS.Platform, Record<string, string | undefined>][] = [
      ['darwin', {}],
      ['linux', {}],
      ['linux', { XDG_DATA_HOME: '/data/xdg' }],
      ['win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }],
    ];
    for (const [platform, env] of cases) {
      expect(legacyDesktopDataDir(platform, env, '/home/u')).toBe(legacyDataDir(platform, env, '/home/u'));
      expect(defaultDesktopDataDir(platform, env, '/home/u')).toBe(defaultDataDir(platform, env, '/home/u'));
    }
    for (const platform of ['darwin', 'linux'] as const) {
      const fresh = freshHome();
      expect(resolveDefaultDesktopDataDir(platform, {}, fresh)).toEqual({ dir: defaultDataDir(platform, {}, fresh), legacy: false });
      const home = freshHome();
      putHistory(legacyDataDir(platform, {}, home));
      expect(resolveDefaultDesktopDataDir(platform, {}, home)).toEqual({ dir: legacyDataDir(platform, {}, home), legacy: true });
      expect(resolveDefaultDataDir(platform, {}, home)).toBe(legacyDataDir(platform, {}, home));
    }
  });
});

describe('trousseau : reprise des mots de passe de l’ancien service', () => {
  function fakeStore(): SecretStore & { values: Map<string, string> } {
    const values = new Map<string, string>();
    return {
      kind: 'keyring',
      values,
      get: async (a) => values.get(a) ?? null,
      set: async (a, v) => void values.set(a, v),
      delete: async (a) => values.delete(a),
    };
  }

  it('lit le nouveau service en priorité', async () => {
    const primary = fakeStore();
    const legacy = fakeStore();
    primary.values.set('c1', 'nouveau');
    legacy.values.set('c1', 'ancien');
    expect(await new LegacyFallbackSecretStore(primary, legacy).get('c1')).toBe('nouveau');
    expect(legacy.values.get('c1')).toBe('ancien');
  });

  it('retrouve un mot de passe de l’ancien service, le recopie et conserve l’ancienne entrée', async () => {
    const primary = fakeStore();
    const legacy = fakeStore();
    legacy.values.set('c2', 'secret');
    legacy.values.set('autre', 'intouchable');
    const store = new LegacyFallbackSecretStore(primary, legacy);
    expect(await store.get('c2')).toBe('secret');
    expect(primary.values.get('c2')).toBe('secret');
    expect(legacy.values.get('c2')).toBe('secret');
    expect(legacy.values.get('autre')).toBe('intouchable');
    expect(primary.values.has('autre')).toBe(false);
    expect(await store.get('absent')).toBeNull();
  });

  it('la recopie qui échoue ne fait pas perdre la valeur', async () => {
    const legacy = fakeStore();
    legacy.values.set('c3', 'secret');
    const primary: SecretStore = {
      kind: 'keyring',
      get: async () => null,
      set: async () => {
        throw new Error('verrouillé');
      },
      delete: async () => false,
    };
    expect(await new LegacyFallbackSecretStore(primary, legacy).get('c3')).toBe('secret');
    expect(legacy.values.get('c3')).toBe('secret');
  });

  it('un nouveau mot de passe remplace l’ancienne entrée obsolète du même compte seulement', async () => {
    const primary = fakeStore();
    const legacy = fakeStore();
    legacy.values.set('c4', 'périmé');
    legacy.values.set('c5', 'autre');
    await new LegacyFallbackSecretStore(primary, legacy).set('c4', 'neuf');
    expect(primary.values.get('c4')).toBe('neuf');
    expect(legacy.values.has('c4')).toBe(false);
    expect(legacy.values.get('c5')).toBe('autre');
  });

  it('oublier un mot de passe le retire des deux services', async () => {
    const primary = fakeStore();
    const legacy = fakeStore();
    primary.values.set('c6', 'a');
    legacy.values.set('c6', 'b');
    const store = new LegacyFallbackSecretStore(primary, legacy);
    expect(await store.delete('c6')).toBe(true);
    expect(primary.values.has('c6') || legacy.values.has('c6')).toBe(false);
    expect(await store.delete('c6')).toBe(false);
  });
});

describe('publication : scripts de construction', () => {
  it('neutralizeBuildRoot remplace le chemin absolu de construction (idempotent)', () => {
    const dir = path.join(tmpRoot, 'standalone');
    fs.mkdirSync(dir, { recursive: true });
    const root = '/Users/quelquun/projets/databridge';
    const file = path.join(dir, 'server.js');
    fs.writeFileSync(file, `const nextConfig = {"outputFileTracingRoot":${JSON.stringify(root)},"repoRoot":${JSON.stringify(root)}};`);
    expect(neutralizeBuildRoot(root, [file, path.join(dir, 'absent.json')])).toBe(1);
    expect(fs.readFileSync(file, 'utf8')).toBe('const nextConfig = {"outputFileTracingRoot":".","repoRoot":"."};');
    expect(neutralizeBuildRoot(root, [file])).toBe(0);
    const win = 'D:\\a\\databridge\\databridge';
    fs.writeFileSync(file, `{"appDir":${JSON.stringify(win)}}`);
    expect(neutralizeBuildRoot(win, [file])).toBe(1);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"appDir":"."}');
  });

  it('signedConfig : Developer ID, runtime renforcé et notarisation sur macOS seulement', () => {
    const base = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'electron-builder.json'), 'utf8'));
    const signed = signedConfig(base);
    expect(base.mac.identity).toBe('-');
    expect(signed.mac.identity).toBeUndefined();
    expect(signed.mac.hardenedRuntime).toBe(true);
    expect(signed.mac.notarize).toBe(true);
    expect(signed.win).toEqual(base.win);
    expect(signed.linux).toEqual(base.linux);
    expect(signed.afterPack).toBe(base.afterPack);
    expect(signed.electronFuses).toEqual(base.electronFuses);
    expect(JSON.stringify(signed)).not.toMatch(/PASSWORD|CSC_LINK|APPLE_ID/);
  });

  it('electron-builder.json : nom, identifiant et noms d’artefacts', () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'electron-builder.json'), 'utf8'));
    expect(cfg.productName).toBe('DataBridge');
    expect(cfg.appId).toBe('io.github.ryanelr.databridge');
    expect(cfg.artifactName).toContain('${os}-${arch}');
    expect(cfg.linux.target).toEqual(['AppImage', 'deb']);
    expect(cfg.publish).toBeNull();
  });

  it('check-artifact-paths : détecte dossier personnel et dossier de construction, ignore les exemples', () => {
    const needles = forbiddenNeedles({ CI: 'true', GITHUB_WORKSPACE: 'D:\\a\\databridge\\databridge', HOME: '/Users/runner' });
    expect(needles).toContain('D:\\\\a\\\\databridge\\\\databridge');
    expect(needles).not.toContain('/Users/runner');
    expect(findProblems('x "/Users/alice/projet" y', [])).toHaveLength(1);
    expect(findProblems('C:\\\\Users\\\\bob\\\\app', [])).toHaveLength(1);
    expect(findProblems('/home/carol/.cache', [])).toHaveLength(1);
    expect(findProblems('exemple : /Users/foo/bar et /home/runner/x', [])).toEqual([]);
    expect(findProblems('a D:\\\\a\\\\databridge\\\\databridge\\\\x', needles)).toHaveLength(1);

    const release = path.join(tmpRoot, 'release');
    const res = path.join(release, 'linux-unpacked', 'resources', 'server');
    fs.mkdirSync(res, { recursive: true });
    fs.writeFileSync(path.join(res, 'server.js'), 'const a = "/Users/foo/doc";');
    fs.writeFileSync(path.join(release, 'builder-debug.yml'), '/home/dave/ignored (hors application)');
    expect(checkArtifacts(release, { CI: 'true' }).findings).toEqual([]);
    fs.writeFileSync(path.join(res, 'leak.json'), '{"root":"/home/dave/work/databridge"}');
    const r = checkArtifacts(release, { CI: 'true' });
    expect(r.roots).toHaveLength(1);
    expect(r.findings.map((f: { file: string }) => f.file)).toEqual([path.join('linux-unpacked', 'resources', 'server', 'leak.json')]);
  });
});
