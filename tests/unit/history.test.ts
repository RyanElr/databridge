import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultDataDir, getDataPaths } from '@/server/config/paths';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '@/server/config/settings';
import { createHistoryStore, type HistoryStore } from '@/server/history';
import { openHistoryDatabase, schemaVersion } from '@/server/history/sqlite';
import { modeOf } from '@/server/security/fsPerms';
import type { BackupRecord } from '@/server/types';

const PWD = `p@ss:w/rd%#?&"'\\ é`;
let store: HistoryStore;
let dataDir: string;

beforeAll(() => {
  dataDir = process.env.DATABRIDGE_DATA_DIR as string;
  // Garde-fou : jamais le vrai dossier de données.
  expect(dataDir.startsWith(os.tmpdir()) || dataDir.startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
  expect(dataDir).not.toBe(defaultDataDir());
  store = createHistoryStore(openHistoryDatabase());
});

afterAll(() => store.close());

const baseConn = {
  name: 'Production',
  engine: 'mongodb' as const,
  mode: 'uri' as const,
  scheme: 'mongodb' as const,
  hosts: ['db1.example.com:27017', 'db2.example.com:27017'],
  username: 'admin',
  authSource: 'admin',
  tls: { enabled: true },
  options: { replicaSet: 'rs0' },
  secretStorage: 'keyring' as const,
};

describe('SQLite : ouverture et droits', () => {
  it('crée history.db dans DATABRIDGE_DATA_DIR avec dossier 0700 et fichier 0600', () => {
    const p = getDataPaths();
    expect(p.historyDb).toBe(path.join(dataDir, 'history.db'));
    expect(fs.existsSync(p.historyDb)).toBe(true);
    if (process.platform !== 'win32') {
      expect(modeOf(p.dataDir)).toBe(0o700);
      expect(modeOf(p.tmpDir)).toBe(0o700);
      expect(modeOf(p.historyDb)).toBe(0o600);
    }
  });

  it('applique la migration 001 une seule fois, WAL et clés étrangères actifs', () => {
    expect(schemaVersion(store.db)).toBe(1);
    const again = openHistoryDatabase();
    expect(schemaVersion(again)).toBe(1);
    again.close();
    const jm = store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    expect(jm.journal_mode).toBe('wal');
    const fk = store.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    expect(fk.foreign_keys).toBe(1);
  });
});

describe('dépôt connections', () => {
  it('crée, lit, met à jour et supprime un profil', () => {
    const c = store.connections.create({ ...baseConn, uriWithoutPassword: 'mongodb://admin@db1.example.com:27017/' });
    expect(c.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(store.connections.get(c.id)?.hosts).toEqual(baseConn.hosts);
    const u = store.connections.update(c.id, { name: 'Prod renommée' });
    expect(u?.name).toBe('Prod renommée');
    expect(store.connections.list().map((x) => x.name)).toContain('Prod renommée');
    expect(store.connections.delete(c.id)).toBe(true);
    expect(store.connections.get(c.id)).toBeNull();
  });

  it('refuse une URI contenant encore un mot de passe (brut ou encodé)', () => {
    for (const uri of [
      `mongodb://admin:${PWD}@db.example.com:27017/`,
      `mongodb://admin:${encodeURIComponent(PWD)}@db.example.com:27017/`,
      'mongodb+srv://admin:x@cluster0.example.net/',
    ]) {
      expect(() => store.connections.create({ ...baseConn, name: `n-${uri.length}`, uriWithoutPassword: uri })).toThrow(
        /ne doit pas contenir de mot de passe/,
      );
    }
    const c = store.connections.create({ ...baseConn, name: 'Sans secret', uriWithoutPassword: 'mongodb://admin@h:27017' });
    expect(() => store.connections.update(c.id, { uriWithoutPassword: 'mongodb://admin:pw@h:27017' })).toThrow(/ne doit pas contenir de mot de passe/);
    expect(() => store.connections.update(c.id, { options: { password: 'x' } })).toThrow();
    // Rien n'a fuité dans la base.
    const dump = JSON.stringify(store.db.prepare('SELECT * FROM connections').all());
    expect(dump).not.toContain(PWD);
    expect(dump).not.toContain(encodeURIComponent(PWD));
  });

  it('refuse un nom en double (409)', () => {
    store.connections.create({ ...baseConn, name: 'Unique' });
    expect(() => store.connections.create({ ...baseConn, name: 'Unique' })).toThrow(expect.objectContaining({ code: 'CONNECTION_NAME_TAKEN', message: 'Une connexion porte déjà ce nom.' }));
  });
});

describe('dépôts operations et logs', () => {
  it('crée une opération, applique les mises à jour, contrainte d’unicité de la clé', () => {
    const op = store.operations.create({
      id: 'op-00000001',
      type: 'migration',
      status: 'queued',
      sourceRef: { connectionId: 'c1aaaaaa', db: 'app', collections: ['users'] },
      destRef: { connectionId: 'c2bbbbbb', db: 'app_copy' },
      destState: 'untouched',
      idempotencyKey: 'key-00000001',
      params: { verify: 'quick' },
    });
    expect(op.sourceRef?.collections).toEqual(['users']);
    store.operations.update(op.id, {
      status: 'failed',
      destState: 'partial',
      error: { code: 'X', message: `échec mongodb://u:${PWD}@h:27017` },
    });
    const got = store.operations.get(op.id);
    expect(got?.status).toBe('failed');
    expect(got?.destState).toBe('partial');
    expect(got?.error?.message).not.toContain(PWD);
    expect(store.operations.getByIdempotencyKey('key-00000001')?.id).toBe(op.id);
    expect(() =>
      store.operations.create({
        id: 'op-00000002',
        type: 'backup',
        status: 'queued',
        destState: 'not_applicable',
        idempotencyKey: 'key-00000001',
      }),
    ).toThrow(/UNIQUE/);
  });

  it('refuse des paramètres contenant un secret', () => {
    expect(() =>
      store.operations.create({
        id: 'op-00000003',
        type: 'backup',
        status: 'queued',
        destState: 'not_applicable',
        idempotencyKey: 'key-00000003',
        params: { uri: 'mongodb://u:pw@h' },
      }),
    ).toThrow(/contiennent des données sensibles/);
  });

  it('marque les opérations actives comme interrompues', () => {
    store.operations.create({
      id: 'op-00000004',
      type: 'compare',
      status: 'running',
      destState: 'not_applicable',
      idempotencyKey: 'key-00000004',
    });
    expect(store.operations.markActiveAsInterrupted()).toBeGreaterThanOrEqual(1);
    expect(store.operations.get('op-00000004')?.status).toBe('interrupted');
  });

  it('les journaux sont masqués avant insertion et paginés', () => {
    store.logs.append('op-00000001', 'error', 'mongodump', `connexion mongodb://admin:${PWD}@h:27017 refusée`);
    store.logs.append('op-00000001', 'info', 'app', 'ligne 2');
    const all = store.logs.list('op-00000001');
    expect(all).toHaveLength(2);
    expect(all[0]?.message).not.toContain(PWD);
    expect(all[0]?.message).toContain('****');
    const raw = JSON.stringify(store.db.prepare('SELECT message FROM operation_logs').all());
    expect(raw).not.toContain('w/rd');
    expect(store.logs.list('op-00000001', { afterId: all[0]?.id ?? 0 })).toHaveLength(1);
  });

  it('collections d’opération : upsert', () => {
    store.operations.upsertCollections('op-00000001', [
      { sourceNs: 'app.users', targetNs: 'app_copy.users', docsTotal: 10, docsDone: 0, bytes: 100, status: 'pending' },
    ]);
    store.operations.upsertCollections('op-00000001', [
      { sourceNs: 'app.users', targetNs: 'app_copy.users', docsTotal: 10, docsDone: 10, bytes: 100, status: 'done' },
    ]);
    expect(store.operations.listCollections('op-00000001')).toEqual([
      { sourceNs: 'app.users', targetNs: 'app_copy.users', docsTotal: 10, docsDone: 10, bytes: 100, status: 'done' },
    ]);
  });
});

describe('dépôts backups, reports, settings', () => {
  it('backups', () => {
    const rec: BackupRecord = {
      id: 'bk-00000001',
      db: 'app',
      collections: 'all',
      filePath: path.join(dataDir, 'backups', 'bk-00000001.archive.gz'),
      sizeBytes: 1234,
      sha256: 'a'.repeat(64),
      gzip: true,
      createdAt: new Date().toISOString(),
      durationMs: 10,
      origin: 'backup',
      toolVersion: '100.10.0',
      status: 'ok',
    };
    expect(store.backups.create(rec)).toEqual(rec);
    expect(store.backups.list()).toHaveLength(1);
    expect(store.backups.setStatus(rec.id, 'missing')).toBe(true);
    expect(store.backups.get(rec.id)?.status).toBe('missing');
    expect(() => store.backups.create({ ...rec, id: 'bk-2', sha256: 'zz' })).toThrow();
  });

  it('reports', () => {
    const r = store.reports.create({ kind: 'dryrun', planHash: 'b'.repeat(64), report: { blocking: false } });
    expect(store.reports.getParsed<{ blocking: boolean }>(r.id)?.report.blocking).toBe(false);
    expect(() => store.reports.create({ kind: 'bogus' as 'dryrun', report: {} })).toThrow();
  });

  it('settings : valeurs par défaut, mise à jour validée, valeur corrompue ignorée', () => {
    expect(loadSettings(store.settings)).toEqual(DEFAULT_SETTINGS);
    const next = saveSettings(store.settings, { maxConcurrentReads: 3 });
    expect(next.maxConcurrentReads).toBe(3);
    expect(() => saveSettings(store.settings, { maxConcurrentWrites: 0 })).toThrow();
    expect(() => saveSettings(store.settings, { toolsDir: 'relatif/bin' })).toThrow();
    store.settings.set('deepCompareSampleLimit', 'pas un nombre');
    expect(loadSettings(store.settings).deepCompareSampleLimit).toBe(1000);
  });
});
