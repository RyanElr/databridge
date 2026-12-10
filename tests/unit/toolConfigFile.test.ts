import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getDataPaths } from '@/server/config/paths';
import {
  buildConfigYaml,
  createToolConfigFile,
  createToolConfigFileForOp,
  ToolConfigError,
  withToolConfigFile,
} from '@/server/process/toolConfigFile';
import { POSIX_PERMS, modeOf } from '@/server/security/fsPerms';
import { clearRegisteredSecrets, MASK, redact } from '@/server/security/redact';

const PWD = `p@ss:w/rd%#?&"'\\ é`;
const URI = `mongodb://${encodeURIComponent('dbx user')}:${encodeURIComponent(PWD)}@127.0.0.1:27017/?authSource=admin`;

afterEach(() => clearRegisteredSecrets());

describe('toolConfigFile', () => {
  it('contenu YAML : chaîne JSON double-quotée, relisible à l’identique', () => {
    const yaml = buildConfigYaml(URI);
    expect(yaml.startsWith('uri: "mongodb://')).toBe(true);
    expect(JSON.parse(yaml.slice('uri: '.length).trim())).toBe(URI);
    expect(yaml.split('\n').filter(Boolean)).toHaveLength(1);
  });

  it('refuse une URI invalide ou multi-lignes', () => {
    expect(() => buildConfigYaml('http://x')).toThrow(ToolConfigError);
    expect(() => buildConfigYaml('mongodb://h\nuri: "x"')).toThrow(ToolConfigError);
    expect(() => buildConfigYaml('mongodb://h ')).toThrow(ToolConfigError);
  });

  it('crée un fichier 0600 dans un dossier 0700, masque les secrets, puis supprime', async () => {
    const handle = await createToolConfigFileForOp('op_cfg_1', { uri: URI, password: PWD });
    expect(fs.readFileSync(handle.path, 'utf8')).toBe(buildConfigYaml(URI));
    if (POSIX_PERMS) {
      expect(modeOf(handle.path)).toBe(0o600);
      expect(modeOf(path.dirname(handle.path))).toBe(0o700);
    }
    expect(redact(`erreur ${PWD} et ${URI}`)).not.toContain('p@ss');
    expect(redact(`erreur ${PWD}`)).toContain(MASK);
    await handle.dispose();
    expect(fs.existsSync(handle.path)).toBe(false);
    await handle.dispose(); // idempotent
    // Une fois supprimé, le secret n'est plus enregistré (le motif URI masque toujours).
    expect(redact(`brut ${PWD}`)).toContain(PWD);
  });

  it('withToolConfigFile supprime le fichier même en cas d’erreur', async () => {
    const dir = path.join(getDataPaths().tmpDir, 'op_cfg_2');
    let seen = '';
    await expect(
      withToolConfigFile(dir, { uri: URI, password: PWD }, async (p) => {
        seen = p;
        expect(fs.existsSync(p)).toBe(true);
        throw new Error('échec simulé');
      }),
    ).rejects.toThrow('échec simulé');
    expect(seen).not.toBe('');
    expect(fs.existsSync(seen)).toBe(false);
  });

  it('refuse un dossier hors de <dataDir>/tmp', async () => {
    const outside = path.join(getDataPaths().dataDir, 'ailleurs');
    await expect(createToolConfigFile(outside, { uri: URI })).rejects.toThrow(ToolConfigError);
    await expect(createToolConfigFile(getDataPaths().tmpDir, { uri: URI })).rejects.toThrow(ToolConfigError);
  });

  it('deux fichiers successifs ont des noms distincts (jamais d’écrasement)', async () => {
    const a = await createToolConfigFileForOp('op_cfg_3', { uri: URI });
    const b = await createToolConfigFileForOp('op_cfg_3', { uri: URI });
    expect(a.path).not.toBe(b.path);
    await a.dispose();
    await b.dispose();
  });
});
