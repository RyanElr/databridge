import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { transportTargetChanged } from '@/app/api/connections/_lib/service';
import {
  inspectArchive,
  MAX_ARCHIVE_METADATA_BYTES,
  MAX_ARCHIVE_NAMESPACES,
  MAX_REPORTED_PROBLEMS,
} from '@/server/backup/archiveInspect';
import { DEFAULT_SETTINGS, settingsSchema } from '@/server/config/settings';
import { draftToProfile, buildClientConfig } from '@/server/engines/mongodb/uri';
import { assertSafeAuthTransport, transportCheck, transportWarnings } from '@/server/engines/mongodb/transport';
import { candidateDirs, defaultAppDir, inspectBinary, locateTool, unsafePathEntryReason } from '@/server/process/toolLocator';
import {
  ensurePrivateDir,
  existingFolderProblem,
  forbiddenFolderReason,
  modeOf,
  syncedFolderWarning,
  UnsafeFolderError,
} from '@/server/security/fsPerms';
import type { ConnectionProfile } from '@/server/types';
import { findServerJsOperators, toolSafeCollectionName } from '@/server/validation/toolNames';
import { buildArchiveRaw } from '../helpers/backupArchive';
// @ts-expect-error module JavaScript sans types (script de lancement)
import { sanitizePath } from '../../scripts/run-next.mjs';
// @ts-expect-error module JavaScript sans types (script de construction)
import { patchServerScript } from '../../scripts/standalone.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dbx-sec-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = (name = 'd') => path.join(root, `${name}${n++}`);

/* ------------------------------------------------------------------ */
/* CYB-004 : transport                                                 */
/* ------------------------------------------------------------------ */

describe('CYB-004 : PLAIN sans TLS, avertissements TLS, oubli du mot de passe', () => {
  const draft = (over: Record<string, unknown>) =>
    ({ mode: 'fields', name: 'x', secretStorage: 'none', scheme: 'mongodb', hosts: ['db.example.com:27017'], username: 'u', tls: { enabled: false }, options: {}, ...over }) as never;

  it('refuse authMechanism=PLAIN sans TLS vers un hôte distant (champs et URI)', () => {
    expect(() => draftToProfile(draft({ authMechanism: 'PLAIN' }))).toThrow(/PLAIN/);
    expect(() => draftToProfile({ mode: 'uri', name: 'x', secretStorage: 'none', uri: 'mongodb://u@db.example.com/?authMechanism=PLAIN' } as never)).toThrow(
      expect.objectContaining({ code: 'INSECURE_AUTH', status: 400 }),
    );
  });

  it('accepte PLAIN avec TLS, ou sans TLS vers le bouclage uniquement', () => {
    expect(() => draftToProfile(draft({ authMechanism: 'PLAIN', tls: { enabled: true } }))).not.toThrow();
    for (const h of ['127.0.0.1:27017', 'localhost', '[::1]:27018']) {
      expect(() => draftToProfile(draft({ authMechanism: 'PLAIN', hosts: [h] })), h).not.toThrow();
    }
    // Un seul hôte distant suffit à refuser.
    expect(() => draftToProfile(draft({ authMechanism: 'PLAIN', hosts: ['127.0.0.1', 'db.example.com'] }))).toThrow(/PLAIN/);
    // mongodb+srv : TLS par défaut.
    expect(() => draftToProfile(draft({ authMechanism: 'PLAIN', scheme: 'mongodb+srv', hosts: ['c.example.net'], tls: { enabled: true } }))).not.toThrow();
  });

  it('un profil PLAIN sans TLS enregistré avant la règle est refusé à l’usage', () => {
    expect(() =>
      buildClientConfig({ scheme: 'mongodb', hosts: ['db.example.com'], username: 'u', authMechanism: 'PLAIN', tls: { enabled: false }, options: {} }, { password: 'p' }),
    ).toThrow(/PLAIN/);
    expect(() => assertSafeAuthTransport({ hosts: ['db.example.com'], tls: { enabled: false }, authMechanism: 'SCRAM-SHA-256' })).not.toThrow();
  });

  it('avertissement et contrôle « warn » quand TLS est désactivé vers un hôte distant', () => {
    expect(transportWarnings({ hosts: ['db.example.com'], tls: { enabled: false } })).toHaveLength(1);
    expect(transportWarnings({ hosts: ['127.0.0.1:27017'], tls: { enabled: false } })).toEqual([]);
    expect(transportWarnings({ hosts: ['db.example.com'], tls: { enabled: true } })).toEqual([]);
    expect(transportCheck('destination', { hosts: ['db.example.com'], tls: { enabled: false } })).toMatchObject({
      id: 'destination.transport',
      status: 'warn',
    });
    expect(transportCheck('source', { hosts: ['localhost'], tls: { enabled: false } })).toBeNull();
  });

  it('changement d’hôtes, de schéma, de TLS ou de mécanisme = nouvelle cible', () => {
    const base: Pick<ConnectionProfile, 'hosts' | 'scheme' | 'tls' | 'authMechanism'> = {
      hosts: ['a.example.com:27017', 'b.example.com:27017'],
      scheme: 'mongodb',
      tls: { enabled: true },
    };
    expect(transportTargetChanged(base, { ...base, hosts: ['B.example.com:27017', 'a.example.com:27017'] })).toBe(false);
    expect(transportTargetChanged(base, { ...base, authMechanism: 'DEFAULT' })).toBe(false);
    expect(transportTargetChanged(base, { ...base, hosts: ['evil.example.com:27017'] })).toBe(true);
    expect(transportTargetChanged(base, { ...base, scheme: 'mongodb+srv' })).toBe(true);
    expect(transportTargetChanged(base, { ...base, tls: { enabled: false } })).toBe(true);
    expect(transportTargetChanged(base, { ...base, tls: { enabled: true, caFile: '/x/ca.pem' } })).toBe(true);
    expect(transportTargetChanged(base, { ...base, authMechanism: 'PLAIN' })).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* CYB-006 : archive hostile                                           */
/* ------------------------------------------------------------------ */

describe('CYB-006 : plafonds de l’inspection d’archive', () => {
  const write = (buf: Buffer) => {
    const f = path.join(root, `h${n++}.archive.gz`);
    fs.writeFileSync(f, zlib.gzipSync(buf));
    return f;
  };

  it('plus de 10 000 espaces de noms : arrêt propre', async () => {
    const many = Array.from({ length: MAX_ARCHIVE_NAMESPACES + 1 }, (_, i) => ({ db: 'dbx_test_h', collection: `c${i}`, docs: [] }));
    const r = await inspectArchive(write(buildArchiveRaw(many)));
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual([`Trop d’espaces de noms dans l’archive (plus de ${MAX_ARCHIVE_NAMESPACES}).`]);
    expect(r.namespaces.length).toBeLessThanOrEqual(MAX_ARCHIVE_NAMESPACES);
  });

  it('nom d’espace de noms de plus de 255 octets : refusé', async () => {
    const r = await inspectArchive(write(buildArchiveRaw([{ db: 'dbx_test_h', collection: 'é'.repeat(130), docs: [] }])));
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatch(/^Nom d’espace de noms de plus de 255 octets dans l’archive\.$/);
  });

  it('métadonnées cumulées au-delà de 64 Mio : refusé', async () => {
    // 5 collections portant chacune ~14 Mio d'options : > 64 Mio au total.
    const big = 'x'.repeat(14 * 1024 * 1024);
    const nss = Array.from({ length: 5 }, (_, i) => ({ db: 'dbx_test_h', collection: `c${i}`, options: { comment: big }, docs: [] }));
    const r = await inspectArchive(write(buildArchiveRaw(nss)));
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toBe(`Métadonnées de collection de plus de ${MAX_ARCHIVE_METADATA_BYTES / (1024 * 1024)} Mio dans l’archive.`);
  }, 60_000);

  it('liste de problèmes bornée', async () => {
    const nss = Array.from({ length: 200 }, (_, i) => ({ db: 'dbx_test_h', collection: `c${i}`, docs: [{ _id: 1 }], crcOverride: 1n }));
    const r = await inspectArchive(write(buildArchiveRaw(nss)));
    expect(r.ok).toBe(false);
    expect(r.problems).toHaveLength(MAX_REPORTED_PROBLEMS + 1);
    expect(r.problems.at(-1)).toBe('… et 150 autres problèmes.');
  });
});

/* ------------------------------------------------------------------ */
/* CYB-007 : noms d'espaces de noms et JavaScript côté serveur         */
/* ------------------------------------------------------------------ */

describe('CYB-007 : règles de noms (comme la migration) et JavaScript côté serveur', () => {
  it('toolSafeCollectionName refuse system.*, $, contrôles, URI', () => {
    for (const ok of ['orders', 'a.b', 'é-x']) expect(toolSafeCollectionName(ok, 'dbx_test_a'), ok).toBe(true);
    for (const bad of ['system.js', 'system.views', 'system.profile', 'a$b', 'x\u0001', 'mongodb://h', '.a', '']) {
      expect(toolSafeCollectionName(bad, 'dbx_test_a'), bad).toBe(false);
    }
  });

  it('repère $function, $where et $accumulator en profondeur', () => {
    expect(findServerJsOperators([{ $match: { $expr: { $function: { body: 'x', args: [], lang: 'js' } } } }])).toEqual(['$function']);
    expect(findServerJsOperators({ $or: [{ $where: 'true' }, { a: 1 }] })).toEqual(['$where']);
    expect(findServerJsOperators([{ $group: { _id: 1, x: { $accumulator: {} } } }])).toEqual(['$accumulator']);
    expect(findServerJsOperators([{ $match: { a: 1 } }])).toEqual([]);
    expect(findServerJsOperators(undefined)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* CYB-009 : dossiers                                                  */
/* ------------------------------------------------------------------ */

describe('CYB-009 : dossiers privés', () => {
  it('dossier créé par l’application : 0700 sur les dossiers créés', () => {
    const top = fresh('created');
    const leaf = path.join(top, 'a', 'b');
    ensurePrivateDir(leaf);
    expect(modeOf(top)).toBe(0o700);
    expect(modeOf(path.join(top, 'a'))).toBe(0o700);
    expect(modeOf(leaf)).toBe(0o700);
  });

  it('dossier existant accessible à d’autres : refusé, JAMAIS modifié', () => {
    const dir = fresh('open');
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o755);
    expect(() => ensurePrivateDir(dir)).toThrow(UnsafeFolderError);
    expect(() => ensurePrivateDir(dir)).toThrow(/^Dossier refusé : Le dossier est accessible à d’autres utilisateurs \(mode 755\)/);
    expect(modeOf(dir)).toBe(0o755);
    fs.chmodSync(dir, 0o700);
    expect(() => ensurePrivateDir(dir)).not.toThrow();
  });

  it('dossier existant d’un autre propriétaire : refusé', () => {
    const dir = fresh('owner');
    fs.mkdirSync(dir, { mode: 0o700 });
    expect(existingFolderProblem(dir, { uid: 999_999 })).toMatch(/appartient à un autre utilisateur/);
    expect(existingFolderProblem(dir)).toBeNull();
    const file = path.join(root, `f${n++}`);
    fs.writeFileSync(file, 'x');
    expect(existingFolderProblem(file)).toMatch(/n’est pas un dossier/);
  });

  it('racine, dossier personnel et dossiers système refusés comme dossier de sauvegardes', () => {
    const home = os.homedir();
    for (const p of ['/', home, '/etc', '/etc/x', '/System/Library', '/usr/local/bin', '/Applications/X', '/tmp', '/Users', '/var']) {
      expect(forbiddenFolderReason(p, { platform: 'darwin' }), p).not.toBeNull();
    }
    for (const p of [path.join(home, 'Backups'), root, '/tmp/sub', '/Volumes/Disk/backups']) {
      expect(forbiddenFolderReason(p, { platform: 'darwin' }), p).toBeNull();
    }
    expect(forbiddenFolderReason('C:\\', { platform: 'win32', home: 'C:\\Users\\me' })).not.toBeNull();
    expect(forbiddenFolderReason('C:\\Windows\\Temp', { platform: 'win32', home: 'C:\\Users\\me' })).not.toBeNull();
    expect(forbiddenFolderReason('C:\\Users\\me', { platform: 'win32', home: 'C:\\Users\\me' })).not.toBeNull();
    expect(forbiddenFolderReason('D:\\Backups', { platform: 'win32', home: 'C:\\Users\\me' })).toBeNull();
    // Validation du réglage : refus à l'enregistrement, valeur stockée invalide ignorée à la lecture.
    expect(settingsSchema.safeParse({ ...DEFAULT_SETTINGS, backupDir: home }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...DEFAULT_SETTINGS, backupDir: '/' }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...DEFAULT_SETTINGS, backupDir: path.join(home, 'Backups') }).success).toBe(true);
  });

  it('avertit pour un dossier synchronisé (iCloud, Dropbox, OneDrive, Google Drive)', () => {
    const home = '/Users/me';
    for (const p of [
      `${home}/Library/Mobile Documents/com~apple~CloudDocs/b`,
      `${home}/Dropbox/b`,
      `${home}/OneDrive - Company/b`,
      `${home}/Library/CloudStorage/GoogleDrive-me@x.test/My Drive/b`,
      `${home}/Google Drive/b`,
    ]) {
      expect(syncedFolderWarning(p), p).toMatch(/^Ce dossier semble synchronisé par /);
    }
    expect(syncedFolderWarning(`${home}/Backups`)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* CYB-010 : recherche des outils                                      */
/* ------------------------------------------------------------------ */

describe('CYB-010 : PATH et binaires des outils', () => {
  it('ignore les entrées PATH dans node_modules ou dans le dossier de l’application, sauf réglage / DATABRIDGE_TOOLS_DIR', () => {
    const dirs = candidateDirs({
      platform: 'darwin',
      appDir: '/work/app',
      toolsDir: '/work/app/.tools/bin',
      env: {
        DATABRIDGE_TOOLS_DIR: '/work/app/node_modules/x/bin',
        PATH: '/work/app/node_modules/.bin:/work/node_modules/.bin:/work/app:/work/app/scripts:bin:/usr/bin:/work/app2/bin',
      },
    });
    expect(dirs).toEqual([
      { dir: '/work/app/.tools/bin', origin: 'settings' },
      { dir: '/work/app/node_modules/x/bin', origin: 'env' },
      { dir: '/usr/bin', origin: 'path' },
      { dir: '/work/app2/bin', origin: 'path' },
      { dir: '/opt/homebrew/bin', origin: 'default' },
      { dir: '/usr/local/bin', origin: 'default' },
    ]);
    expect(unsafePathEntryReason('C:\\app\\Node_Modules\\.bin', null, 'win32')).toMatch(/node_modules/);
  });

  it('dossier de l’application déduit du dossier courant (serveur autonome dans .next/standalone)', () => {
    expect(defaultAppDir({}, '/work/app/.next/standalone', 'darwin')).toBe('/work/app');
    expect(defaultAppDir({}, '/work/app', 'darwin')).toBe('/work/app');
    expect(defaultAppDir({ DATABRIDGE_APP_DIR: '/x/y' }, '/work/app', 'darwin')).toBe('/x/y');
  });

  it('refuse un binaire non ordinaire, non exécutable ou modifiable par d’autres', async () => {
    const dir = fresh('bin');
    fs.mkdirSync(dir, { mode: 0o700 });
    const exe = path.join(dir, 'mongodump');
    fs.writeFileSync(exe, '#!/bin/sh\necho "mongodump version: 100.16.1"\n', { mode: 0o700 });
    expect(await inspectBinary(exe)).toEqual({ status: 'ok' });
    expect(await inspectBinary(path.join(dir, 'absent'))).toEqual({ status: 'missing' });

    fs.chmodSync(exe, 0o722);
    expect(await inspectBinary(exe)).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/^Modifiable par d’autres utilisateurs/) });
    fs.chmodSync(exe, 0o600);
    expect(await inspectBinary(exe)).toMatchObject({ status: 'rejected', reason: 'Non exécutable.' });
    fs.chmodSync(exe, 0o700);
    expect(await inspectBinary(exe, { uid: 999_999 })).toMatchObject({ status: 'rejected', reason: 'Appartient à un autre utilisateur.' });

    const sub = path.join(dir, 'mongorestore');
    fs.mkdirSync(sub);
    expect(await inspectBinary(sub)).toMatchObject({ status: 'rejected', reason: 'Pas un fichier ordinaire.' });

    // Dossier parent accessible en écriture au groupe : refusé (le binaire pourrait être remplacé).
    const shared = fresh('shared');
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o775);
    const exe2 = path.join(shared, 'mongodump');
    fs.writeFileSync(exe2, '#!/bin/sh\n', { mode: 0o700 });
    expect(await inspectBinary(exe2)).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/^Son dossier est modifiable par d’autres utilisateurs/) });

    // locateTool : le binaire refusé apparaît dans `rejected`, sans être exécuté.
    fs.chmodSync(exe, 0o722);
    let ran = false;
    const r = await locateTool('mongodump', {
      platform: 'darwin',
      toolsDir: dir,
      env: { PATH: '' },
      appDir: null,
      runVersion: async () => {
        ran = true;
        return 'mongodump version: 100.16.1';
      },
    });
    expect(r.ok).toBe(false);
    expect(ran).toBe(false);
    if (!r.ok) expect(r.problem.rejected[0]).toMatchObject({ path: exe, reason: expect.stringMatching(/^Modifiable par d’autres utilisateurs/) });
  });

  it('scripts/run-next.mjs : PATH nettoyé pour le serveur', () => {
    const out = sanitizePath(['/w/app/node_modules/.bin', '/w/node_modules/.bin', '.', '', 'rel', '/usr/bin', '/w/app/.tools/bin', '/w/app/x', '/usr/bin'].join(':'), {
      appDir: '/w/app',
      toolsDir: '/w/app/.tools/bin',
    });
    expect(out).toBe(['/usr/bin', '/w/app/.tools/bin'].join(':'));
  });
});

/* ------------------------------------------------------------------ */
/* CYB-002 : garde d'écoute du serveur autonome                        */
/* ------------------------------------------------------------------ */

describe('CYB-002 : garde HOSTNAME ajoutée au server.js généré (avant l’écoute)', () => {
  it('refuse HOSTNAME absent, vide ou hors bouclage ; idempotente', () => {
    const file = path.join(root, `server${n++}.mjs`);
    fs.writeFileSync(file, "const hostname = process.env.HOSTNAME || '0.0.0.0'\nconsole.log('LISTEN ' + hostname)\n");
    expect(patchServerScript(file)).toBe(true);
    expect(patchServerScript(file)).toBe(false);
    const run = (hostname: string | undefined) => {
      const env: Record<string, string> = { PATH: process.env.PATH ?? '' };
      if (hostname !== undefined) env.HOSTNAME = hostname;
      return spawnSync(process.execPath, [file], { env: env as NodeJS.ProcessEnv, encoding: 'utf8' });
    };
    for (const h of [undefined, '', '  ', '0.0.0.0', '192.168.1.2', '::']) {
      const r = run(h);
      expect(r.status, String(h)).toBe(1);
      expect(r.stdout).not.toContain('LISTEN');
      expect(r.stderr).toMatch(/Démarrage refusé/);
    }
    for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]']) {
      const r = run(h);
      expect(r.status, h).toBe(0);
      expect(r.stdout).toContain(`LISTEN ${h}`);
    }
  });

  it('échoue si le point d’insertion a disparu (jamais de serveur sans garde)', () => {
    const file = path.join(root, `server${n++}.mjs`);
    fs.writeFileSync(file, 'startServer({ hostname: process.env.HOSTNAME })\n');
    expect(() => patchServerScript(file)).toThrow(/introuvable/);
  });
});
