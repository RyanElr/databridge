import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ProgressTracker } from '@/server/operations/progress';
import { buildDumpArgs, buildRestoreArgs } from '@/server/process/argBuilder';
import type { ParsedToolLine } from '@/server/process/parsers/common';
import { runTool, type ToolLineEvent, type ToolRunResult } from '@/server/process/runner';
import { withToolConfigFile } from '@/server/process/toolConfigFile';
import { clearRegisteredSecrets, secretVariants } from '@/server/security/redact';
import { createOpTmpDir } from '@/server/security/tempFiles';
import type { LogLevel } from '@/server/types';
import { describeWithTools, requireTools, toolsStatus } from '../helpers/toolsAvailable';
import { collectionCounts, dropTestDb, randomTestDb, startTestMongo, type TestMongo } from '../helpers/toolsMongo';

/**
 * Suite « outils réels » : mongodump / mongorestore contre des instances MongoDB locales
 * temporaires (mongodb-memory-server), bases `dbx_test_<aléatoire>` uniquement.
 * Vérifie les points [À VÉRIFIER] de l'architecture (F).
 */

const PWD = `p@ss:w/rd%#?&"'\\ é`;
const WRONG_PWD = `faux-${PWD}`;
const USER = 'dbx root';
const HUGE_DOCS = 1_500_000;
const HOSTILE = ['-dash', 'we ird*"c\\b', 'with space', "q'uote"];

let authMongo: TestMongo;
let plainMongo: TestMongo;
const srcDb = randomTestDb('src');
const createdDbs: { m: () => TestMongo; db: string }[] = [];
let tmpCounter = 0;

function opDir(): string {
  return createOpTmpDir(`tools_${process.pid}_${tmpCounter++}`);
}

function capture() {
  const logs: { level: LogLevel; source: string; message: string }[] = [];
  const lines: ToolLineEvent[] = [];
  const sink = { log: (level: LogLevel, source: string, message: string) => logs.push({ level, source, message }) };
  return { logs, lines, sink };
}

function kinds(lines: ToolLineEvent[]): ParsedToolLine['kind'][] {
  return lines.map((l) => l.parsed.kind);
}

/** Aucune forme du mot de passe dans un texte. */
function expectNoSecret(text: string, secrets: string[] = [PWD, WRONG_PWD]): void {
  for (const s of secrets) for (const v of secretVariants(s)) expect(text.includes(v), `fuite de « ${v} »`).toBe(false);
}

function psArgs(pid: number): Promise<string> {
  return new Promise((resolve) => {
    execFile('ps', ['-ww', '-o', 'args=', '-p', String(pid)], (err, stdout) => resolve(err ? '' : stdout));
  });
}

function psAll(): Promise<string> {
  return new Promise((resolve) => {
    execFile('ps', ['-ww', '-ax', '-o', 'args='], { maxBuffer: 32 * 1024 * 1024 }, (err, stdout) =>
      resolve(err ? '' : stdout),
    );
  });
}

describeWithTools('processus mongodump / mongorestore (outils réels)', () => {
  beforeAll(async () => {
    clearRegisteredSecrets();
    authMongo = await startTestMongo({ auth: { user: USER, password: PWD } });
    plainMongo = await startTestMongo();
    const db = authMongo.client.db(srcDb);
    await db.collection('small').insertMany([{ a: 1 }, { a: 2 }, { a: 3 }]);
    for (const [i, name] of HOSTILE.entries()) {
      await db.collection(name).insertMany(Array.from({ length: i + 1 }, (_, k) => ({ k })));
    }
    await db.collection('small').createIndex({ a: 1 }, { unique: true });
    const huge = db.collection('huge');
    for (let b = 0; b < HUGE_DOCS / 50_000; b++) {
      await huge.insertMany(
        Array.from({ length: 50_000 }, (_, i) => ({ i: b * 50_000 + i, s: `${b}-${i}-`.padEnd(140, 'x') })),
        { ordered: false },
      );
    }
    await plainMongo.client.db(srcDb).collection('plain').insertMany([{ p: 1 }, { p: 2 }]);
  }, 240_000);

  afterAll(async () => {
    for (const { m, db } of createdDbs) await dropTestDb(m().client, db).catch(() => {});
    await dropTestDb(authMongo?.client, srcDb).catch(() => {});
    await authMongo?.stop();
    await plainMongo?.stop();
    clearRegisteredSecrets();
  }, 60_000);

  it('outils trouvés par toolLocator (DATABRIDGE_TOOLS_DIR ou PATH), version ≥ 100.9', () => {
    const { mongodump, mongorestore } = requireTools();
    expect(toolsStatus.ok).toBe(true);
    expect(path.isAbsolute(mongodump.path)).toBe(true);
    if (process.env.DATABRIDGE_TOOLS_DIR) expect(mongodump.origin).toBe('env');
    expect(mongorestore.version.split('.')[0]).toBe('100');
  });

  it(
    'dump + restore avec mot de passe difficile (--config), renommage, noms hostiles ; aucun secret dans ps ni les journaux',
    async () => {
      const { mongodump, mongorestore } = requireTools();
      const dir = opDir();
      const archive = path.join(dir, 'hostile.archive.gz');
      const dst = randomTestDb('dst');
      createdDbs.push({ m: () => authMongo, db: dst });
      const all = (await authMongo.client.db(srcDb).listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
      const dumpCap = capture();
      const restoreCap = capture();
      const psSeen: string[] = [];
      let configPath = '';

      const [dumpRes, restoreRes] = await withToolConfigFile(dir, { uri: authMongo.uriWith(), password: PWD }, async (cfg) => {
        configPath = cfg;
        expect(fs.readFileSync(cfg, 'utf8')).toContain(encodeURIComponent(PWD));
        const d = await runTool({
          executable: mongodump.path,
          args: buildDumpArgs({
            configFile: cfg,
            archiveFile: archive,
            db: srcDb,
            selection: { selected: ['small', ...HOSTILE], available: all },
            numParallelCollections: 2,
          }),
          sink: dumpCap.sink,
          onLine: (l) => dumpCap.lines.push(l),
          onSpawn: (pid) => void Promise.all([psArgs(pid), psAll()]).then((o) => psSeen.push(...o)),
          secrets: [PWD],
        });
        const r = await runTool({
          executable: mongorestore.path,
          args: buildRestoreArgs({
            configFile: cfg,
            archiveFile: archive,
            sourceDb: srcDb,
            targetDb: dst,
            // Sous-ensemble : prouve l'échappement des motifs --nsInclude.
            collections: ['small', '-dash', 'we ird*"c\\b', "q'uote"],
            writeConcern: 'w1',
          }),
          sink: restoreCap.sink,
          onLine: (l) => restoreCap.lines.push(l),
          onSpawn: (pid) => void Promise.all([psArgs(pid), psAll()]).then((o) => psSeen.push(...o)),
          secrets: [PWD],
        });
        return [d, r] as const;
      });

      expect(dumpRes.outcome, dumpRes.lastError ?? '').toBe('succeeded');
      expect(restoreRes.outcome, restoreRes.lastError ?? '').toBe('succeeded');
      expect(fs.existsSync(configPath)).toBe(false);

      // Dump : toutes les collections retenues, pas `huge` (exclue).
      const dumped = dumpRes.collections.map((c) => c.ns).sort();
      expect(dumped).toEqual(['small', ...HOSTILE].map((c) => `${srcDb}.${c}`).sort());
      expect(dumpRes.collections.every((c) => c.status === 'done')).toBe(true);

      // Restore : seulement le sous-ensemble, sous le nouveau nom de base.
      expect(restoreRes.summary).toEqual({ restored: 3 + 1 + 2 + 4, failed: 0 });
      const counts = await collectionCounts(authMongo.client, dst);
      expect(counts).toEqual({ '-dash': 1, "q'uote": 4, small: 3, 'we ird*"c\\b': 2 });
      expect(restoreRes.collections.every((c) => c.ns.startsWith(`${dst}.`))).toBe(true);
      expect(kinds(restoreCap.lines)).toContain('indexes');
      expect(kinds(restoreCap.lines)).not.toContain('existingCollection');
      const idx = await authMongo.client.db(dst).collection('small').indexes();
      expect(idx.some((i) => i.name === 'a_1' && i.unique === true)).toBe(true);
      // Source intacte.
      expect((await collectionCounts(authMongo.client, srcDb)).small).toBe(3);

      // Aucun secret : ps (processus lui-même et liste complète), journaux, lignes, résultats.
      expect(psSeen.length).toBeGreaterThan(0);
      expect(psSeen.join('\n')).toContain('--config=');
      expectNoSecret(psSeen.join('\n'));
      expectNoSecret(JSON.stringify([dumpCap.logs, restoreCap.logs, dumpCap.lines, restoreCap.lines, dumpRes, restoreRes]));
      // Aucune ligne de journal ne reste non analysée de façon inattendue côté dump.
      expect(kinds(dumpCap.lines).filter((k) => k === 'log')).toEqual([]);
    },
    120_000,
  );

  it(
    'progression réelle sur une grosse collection (dump : documents ; restore : octets)',
    async () => {
      const { mongodump, mongorestore } = requireTools();
      const dir = opDir();
      const archive = path.join(dir, 'huge.archive.gz');
      const dst = randomTestDb('huge');
      createdDbs.push({ m: () => authMongo, db: dst });
      const all = (await authMongo.client.db(srcDb).listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
      const stats = await authMongo.client
        .db(srcDb)
        .collection('huge')
        .aggregate<{ storageStats: { size: number } }>([{ $collStats: { storageStats: {} } }])
        .toArray();
      const dataSize = stats[0]?.storageStats.size ?? 0;
      const dumpLines: ToolLineEvent[] = [];
      const restoreLines: ToolLineEvent[] = [];
      const dumpTracker = new ProgressTracker({ collections: [{ ns: `${srcDb}.huge`, docsTotal: HUGE_DOCS }] });
      const restoreTracker = new ProgressTracker({ bytesTotal: dataSize });
      const fractions: number[] = [];

      const [d, r] = await withToolConfigFile(dir, { uri: authMongo.uriWith(), password: PWD }, async (cfg) => {
        const d = await runTool({
          executable: mongodump.path,
          args: buildDumpArgs({
            configFile: cfg,
            archiveFile: archive,
            db: srcDb,
            selection: { selected: ['huge'], available: all },
          }),
          tracker: dumpTracker,
          onLine: (l) => dumpLines.push(l),
        });
        const r = await runTool({
          executable: mongorestore.path,
          args: buildRestoreArgs({ configFile: cfg, archiveFile: archive, sourceDb: srcDb, targetDb: dst, collections: 'all', writeConcern: 'w1' }),
          tracker: restoreTracker,
          sink: { log: () => {}, progress: (s) => s.phaseFraction !== null && fractions.push(s.phaseFraction) },
          onLine: (l) => restoreLines.push(l),
        });
        return [d, r] as const;
      });

      expect(d.outcome, d.lastError ?? '').toBe('succeeded');
      expect(r.outcome, r.lastError ?? '').toBe('succeeded');
      expect(d.collections).toEqual([{ ns: `${srcDb}.huge`, docs: HUGE_DOCS, failures: null, status: 'done' }]);
      expect(dumpTracker.snapshot().docsDone).toBe(HUGE_DOCS);
      expect(r.summary).toEqual({ restored: HUGE_DOCS, failed: 0 });
      expect(await authMongo.client.db(dst).collection('huge').countDocuments({})).toBe(HUGE_DOCS);

      const dumpProgress = dumpLines.filter((l) => l.parsed.kind === 'docsProgress');
      const restoreProgress = restoreLines.filter((l) => l.parsed.kind === 'bytesProgress');
      // Les outils n'écrivent la progression que toutes les ~3 s (relevé sur 100.16.1).
      if (d.durationMs > 3_500) expect(dumpProgress.length).toBeGreaterThan(0);
      if (r.durationMs > 3_500) expect(restoreProgress.length).toBeGreaterThan(0);
      for (const l of dumpProgress) {
        const p = l.parsed as Extract<ParsedToolLine, { kind: 'docsProgress' }>;
        expect(p.docsTotal).toBe(HUGE_DOCS);
        expect(p.docsDone).toBeLessThanOrEqual(HUGE_DOCS);
      }
      for (const l of restoreProgress) {
        const p = l.parsed as Extract<ParsedToolLine, { kind: 'bytesProgress' }>;
        expect(p.bytesTotal).toBeNull(); // archive : pas de total côté outil
        expect(p.bytesDone).toBeLessThanOrEqual(dataSize * 1.05);
      }
      // Fraction réelle, croissante, bornée.
      expect(fractions.every((f, i) => f >= 0 && f <= 1 && (i === 0 || f >= (fractions[i - 1] ?? 0)))).toBe(true);
      process.stdout.write(
        `[tests/tools] dump ${d.durationMs} ms (${dumpProgress.length} ligne(s) de progression), ` +
          `restore ${r.durationMs} ms (${restoreProgress.length} ligne(s)), dataSize ${dataSize} o\n`,
      );
    },
    180_000,
  );

  it(
    'annulation en cours de dump puis de restore : SIGINT, destination partielle conservée, config supprimée',
    async () => {
      const { mongodump, mongorestore } = requireTools();
      const dir = opDir();
      const full = path.join(dir, 'full.archive.gz');
      const partial = path.join(dir, 'partial.archive.gz');
      const dst = randomTestDb('cancel');
      createdDbs.push({ m: () => authMongo, db: dst });
      const all = (await authMongo.client.db(srcDb).listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
      let configPath = '';
      let dumpCancel: ToolRunResult | undefined;
      let restoreCancel: ToolRunResult | undefined;

      await withToolConfigFile(dir, { uri: authMongo.uriWith(), password: PWD }, async (cfg) => {
        configPath = cfg;
        const sel = { selected: ['huge'], available: all };
        // Archive complète pour le restore.
        const ok = await runTool({
          executable: mongodump.path,
          args: buildDumpArgs({ configFile: cfg, archiveFile: full, db: srcDb, selection: sel }),
        });
        expect(ok.outcome).toBe('succeeded');

        const ac1 = new AbortController();
        dumpCancel = await runTool({
          executable: mongodump.path,
          args: buildDumpArgs({ configFile: cfg, archiveFile: partial, db: srcDb, selection: sel }),
          signal: ac1.signal,
          onLine: (l) => {
            if (l.parsed.kind === 'collectionStart') setTimeout(() => ac1.abort(), 300);
          },
        });

        const ac2 = new AbortController();
        restoreCancel = await runTool({
          executable: mongorestore.path,
          args: buildRestoreArgs({ configFile: cfg, archiveFile: full, sourceDb: srcDb, targetDb: dst, collections: 'all', writeConcern: 'w1' }),
          signal: ac2.signal,
          onLine: (l) => {
            if (l.parsed.kind === 'collectionStart') setTimeout(() => ac2.abort(), 700);
          },
        });
      });

      expect(fs.existsSync(configPath)).toBe(false);
      expect(dumpCancel?.outcome).toBe('cancelled');
      expect(dumpCancel?.killSteps).toEqual(['SIGINT']);
      expect(dumpCancel?.exitCode).toBe(1);
      expect(dumpCancel?.lastError).toMatch(/termination signal/);
      expect(dumpCancel?.durationMs).toBeLessThan(10_000);
      // L'archive partielle reste sur disque : c'est à l'appelant (backupService) de la supprimer.
      fs.rmSync(partial, { force: true });

      expect(restoreCancel?.outcome).toBe('cancelled');
      expect(restoreCancel?.killSteps).toEqual(['SIGINT']);
      expect(restoreCancel?.collections.find((c) => c.ns === `${dst}.huge`)?.status).toBe('failed');
      const n = await authMongo.client.db(dst).collection('huge').countDocuments({});
      expect(n).toBeGreaterThan(0);
      expect(n).toBeLessThan(HUGE_DOCS);
      // Aucune suppression automatique : la base partielle existe toujours.
      const dbs = (await authMongo.client.db('admin').admin().listDatabases()).databases.map((x) => x.name);
      expect(dbs).toContain(dst);
    },
    180_000,
  );

  it(
    'mauvais mot de passe : échec propre, dernière erreur masquée',
    async () => {
      const { mongodump } = requireTools();
      const dir = opDir();
      const logs: string[] = [];
      let configPath = '';
      const res = await withToolConfigFile(dir, { uri: authMongo.uriWith(USER, WRONG_PWD), password: WRONG_PWD }, async (cfg) => {
        configPath = cfg;
        return runTool({
          executable: mongodump.path,
          args: buildDumpArgs({ configFile: cfg, archiveFile: path.join(dir, 'x.gz'), db: srcDb, selection: 'all' }),
          sink: { log: (_l, _s, m) => logs.push(m) },
        });
      });
      expect(fs.existsSync(configPath)).toBe(false);
      expect(res.outcome).toBe('failed');
      expect(res.exitCode).toBe(1);
      expect(res.lastError).toMatch(/Authentication failed/);
      expectNoSecret(JSON.stringify([res, logs]));
    },
    60_000,
  );

  it(
    'sans authentification : URI sans identifiants dans --config',
    async () => {
      const { mongodump, mongorestore } = requireTools();
      const dir = opDir();
      const archive = path.join(dir, 'plain.gz');
      const dst = randomTestDb('plain');
      createdDbs.push({ m: () => plainMongo, db: dst });
      const [d, r] = await withToolConfigFile(dir, { uri: plainMongo.uriWith() }, async (cfg) => {
        const d = await runTool({
          executable: mongodump.path,
          args: buildDumpArgs({ configFile: cfg, archiveFile: archive, db: srcDb, selection: 'all' }),
        });
        const r = await runTool({
          executable: mongorestore.path,
          // Écriture « majority » acceptée par un serveur autonome 8.x.
          args: buildRestoreArgs({ configFile: cfg, archiveFile: archive, sourceDb: srcDb, targetDb: dst, collections: 'all' }),
        });
        return [d, r] as const;
      });
      expect(d.outcome, d.lastError ?? '').toBe('succeeded');
      expect(r.outcome, r.lastError ?? '').toBe('succeeded');
      expect(await collectionCounts(plainMongo.client, dst)).toEqual({ plain: 2 });
    },
    60_000,
  );
});
