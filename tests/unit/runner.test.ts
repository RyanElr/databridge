import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getDataPaths } from '@/server/config/paths';
import { ProgressTracker } from '@/server/operations/progress';
import { OperationInterruptedError } from '@/server/operations/registry';
import { buildDumpArgs, buildRestoreArgs, type BuiltToolArgs } from '@/server/process/argBuilder';
import {
  assertNoSecretInArgs,
  assertToolSucceeded,
  LineSplitter,
  MAX_LINE_LENGTH,
  minimalToolEnv,
  runTool,
  ToolRunError,
} from '@/server/process/runner';
import { clearRegisteredSecrets } from '@/server/security/redact';
import type { LogLevel, ProgressState } from '@/server/types';

/**
 * Mécanique du runner avec un FAUX outil (script Node nommé `mongodump` / `mongorestore`) :
 * environnement, découpage, masquage, progression, codes de sortie, annulation et
 * escalade des signaux. Les vrais outils sont testés dans tests/tools/.
 */

const PWD = `p@ss:w/rd%#?&"'\\ é`;
const FIXTURES = path.join(process.cwd(), 'tests', 'fixtures', 'stderr');
const posixOnly = process.platform === 'win32' ? it.skip : it;

interface Behaviour {
  mode: 'fixture' | 'hang' | 'sigint' | 'chunks';
  fixture?: string;
  exitCode?: number;
  ignore?: string[];
  extraLines?: string[];
}

const FAKE_SOURCE = `
const fs = require('fs');
const path = require('path');
const b = JSON.parse(fs.readFileSync(path.join(__dirname, 'behaviour.json'), 'utf8'));
fs.writeFileSync(path.join(__dirname, 'env.json'), JSON.stringify(process.env));
fs.writeFileSync(path.join(__dirname, 'argv.json'), JSON.stringify(process.argv.slice(2)));
const signals = [];
const note = (s) => { signals.push(s); fs.writeFileSync(path.join(__dirname, 'signals.json'), JSON.stringify(signals)); };
for (const l of b.extraLines || []) process.stderr.write(l + '\\n');
if (b.mode === 'fixture') {
  process.stderr.write(fs.readFileSync(b.fixture, 'utf8'), () => process.exit(b.exitCode || 0));
} else if (b.mode === 'chunks') {
  process.stderr.write('2026-12-10T11:27:37.101+0100\\twriting \\x60d.c\\x60 to "archive \\x60/a\\x60"\\r\\n[####....]  d.c  5/');
  setTimeout(() => process.stderr.write('10  (50.0%)\\r\\ndone dumping \\x60d.c\\x60 (10 documents)', () => process.exit(0)), 50);
} else {
  for (const s of ['SIGINT', 'SIGTERM']) {
    process.on(s, () => {
      note(s);
      if ((b.ignore || []).includes(s)) return;
      process.stderr.write("signal 'interrupt' received; attempting to shut down\\n");
      process.stderr.write('Failed: received termination signal\\n', () => process.exit(1));
    });
  }
  process.stderr.write('2026-12-10T11:27:37.101+0100\\twriting \\x60d.c\\x60 to "archive \\x60/a\\x60"\\n');
  setInterval(() => {}, 1000);
}
`;

let counter = 0;
function fakeTool(name: 'mongodump' | 'mongorestore', behaviour: Behaviour): { exe: string; dir: string } {
  const dir = path.join(getDataPaths().dataDir, `fake-${counter++}`);
  fs.mkdirSync(dir, { recursive: true });
  const exe = path.join(dir, name);
  fs.writeFileSync(exe, `#!${process.execPath}\n${FAKE_SOURCE}`, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'behaviour.json'), JSON.stringify(behaviour));
  return { exe, dir };
}

function dumpArgs(): BuiltToolArgs {
  return buildDumpArgs({ configFile: '/tmp/cfg.yaml', archiveFile: '/tmp/a.gz', db: 'dbx_test_a', selection: 'all' });
}

function restoreArgs(): BuiltToolArgs {
  return buildRestoreArgs({
    configFile: '/tmp/cfg.yaml',
    archiveFile: '/tmp/a.gz',
    sourceDb: 'dbx_test_src',
    targetDb: 'dbx_test_dst',
    collections: 'all',
    writeConcern: 'w1',
  });
}

function collectSink() {
  const logs: { level: LogLevel; source: string; message: string }[] = [];
  const progress: ProgressState[] = [];
  return {
    logs,
    progress,
    sink: {
      log: (level: LogLevel, source: string, message: string) => logs.push({ level, source, message }),
      progress: (s: ProgressState) => progress.push(s),
    },
  };
}

afterEach(() => clearRegisteredSecrets());

describe('LineSplitter', () => {
  it('découpe \\n, \\r\\n, \\r, morceaux partiels et UTF-8 coupé', () => {
    const out: string[] = [];
    const s = new LineSplitter((l) => out.push(l));
    const e = Buffer.from('é');
    s.push('a\r');
    s.push('\nb\rc');
    s.push(Buffer.concat([Buffer.from('\nd'), e.subarray(0, 1)]));
    s.push(Buffer.concat([e.subarray(1), Buffer.from('\n\n')]));
    s.push('fin');
    s.end();
    expect(out).toEqual(['a', 'b', 'c', 'dé', 'fin']);
  });

  it('tronque les lignes trop longues', () => {
    const out: string[] = [];
    const s = new LineSplitter((l) => out.push(l));
    s.push('x'.repeat(MAX_LINE_LENGTH + 10));
    s.push('y\nsuite\n');
    s.end();
    expect(out).toHaveLength(2);
    expect(out[0]?.length).toBe(MAX_LINE_LENGTH + 1);
    expect(out[1]).toBe('suite');
  });
});

describe('minimalToolEnv', () => {
  it('ne garde que la liste blanche, jamais MONGO* ni DATABRIDGE_*', () => {
    const env = minimalToolEnv(
      {
        PATH: '/usr/bin',
        HOME: '/h',
        MONGODB_URI: 'mongodb://u:p@h',
        MONGO_PASSWORD: 'x',
        DATABRIDGE_DATA_DIR: '/d',
        AWS_SECRET_ACCESS_KEY: 's',
        NODE_OPTIONS: '--require x',
      },
      'darwin',
    );
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/h' });
    const win = minimalToolEnv({ Path: 'C:\\W', SystemRoot: 'C:\\Windows', MONGO_X: '1', TEMP: 'C:\\T' }, 'win32');
    expect(win).toEqual({ Path: 'C:\\W', SystemRoot: 'C:\\Windows', TEMP: 'C:\\T' });
  });
});

describe('runTool : garde-fous', () => {
  it('refuse des arguments non construits par argBuilder', async () => {
    const forged = { tool: 'mongorestore', args: ['--drop'] } as unknown as BuiltToolArgs;
    await expect(runTool({ executable: '/x/mongorestore', args: forged })).rejects.toThrow();
  });

  it('refuse un exécutable relatif ou qui ne correspond pas à l’outil', async () => {
    await expect(runTool({ executable: 'mongodump', args: dumpArgs() })).rejects.toThrow(ToolRunError);
    await expect(runTool({ executable: '/x/mongorestore', args: dumpArgs() })).rejects.toThrow(ToolRunError);
    await expect(runTool({ executable: '/x/sh', args: dumpArgs() })).rejects.toThrow(ToolRunError);
  });

  it('refuse un secret ou une URI dans les arguments', () => {
    expect(() => assertNoSecretInArgs(['--db=x', `--archive=/tmp/${PWD}`], [PWD])).toThrow(ToolRunError);
    expect(() => assertNoSecretInArgs([`--archive=/tmp/${encodeURIComponent(PWD)}`], [PWD])).toThrow(ToolRunError);
    expect(() => assertNoSecretInArgs(['--db=mongodb://h'])).toThrow(ToolRunError);
    expect(() => assertNoSecretInArgs(['--db=gzip', '--gzip'], ['gzip'])).not.toThrow(); // secret trop court
  });

  it('annulé avant le lancement : aucun processus', async () => {
    const ac = new AbortController();
    ac.abort();
    const { exe, dir } = fakeTool('mongodump', { mode: 'fixture', fixture: path.join(FIXTURES, 'mongodump-100.16.1-small.txt') });
    const r = await runTool({ executable: exe, args: dumpArgs(), signal: ac.signal });
    expect(r.outcome).toBe('cancelled');
    expect(fs.existsSync(path.join(dir, 'env.json'))).toBe(false);
  });

  it('exécutable introuvable : échec propre', async () => {
    const r = await runTool({ executable: path.join(getDataPaths().dataDir, 'absent', 'mongodump'), args: dumpArgs() });
    expect(r.outcome).toBe('failed');
    expect(r.lastError).toMatch(/^Impossible de démarrer mongodump :/);
    expect(() => assertToolSucceeded(r)).toThrow(ToolRunError);
  });
});

describe('runTool : exécution (faux outil)', () => {
  posixOnly('environnement minimal, arguments séparés, progression réelle, journal masqué', async () => {
    const { exe, dir } = fakeTool('mongodump', {
      mode: 'fixture',
      fixture: path.join(FIXTURES, 'mongodump-100.16.1-progress.txt'),
      extraLines: [`trace mongodb://root:${encodeURIComponent(PWD)}@127.0.0.1:1/ et ${PWD}`],
    });
    const { sink, logs, progress } = collectSink();
    const tracker = new ProgressTracker({ collections: [{ ns: 'dbx_test_src.huge', docsTotal: 1_500_000 }] });
    const r = await runTool({
      executable: exe,
      args: dumpArgs(),
      sink,
      tracker,
      secrets: [PWD],
      env: { ...process.env, MONGODB_URI: 'mongodb://u:x@h', MONGOSH_X: '1', DATABRIDGE_SECRET: 's' },
    });
    expect(r.outcome).toBe('succeeded');
    expect(r.exitCode).toBe(0);
    expect(r.lastError).toBeNull();
    expect(r.collections).toEqual([{ ns: 'dbx_test_src.huge', docs: 1_500_000, failures: null, status: 'done' }]);

    const childEnv = JSON.parse(fs.readFileSync(path.join(dir, 'env.json'), 'utf8')) as Record<string, string>;
    expect(Object.keys(childEnv).filter((k) => /^MONGO|^DATABRIDGE/i.test(k))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'argv.json'), 'utf8'))).toEqual([...dumpArgs().args]);

    // Progression : uniquement les valeurs réellement écrites par l'outil.
    const docs = progress.map((p) => p.docsDone);
    expect(docs).toContain(1_236_447);
    expect(docs.at(-1)).toBe(1_500_000);
    expect(progress.at(-1)?.collections[0]?.status).toBe('done');
    // Journal : pas de ligne de progression, aucun secret.
    const all = JSON.stringify(logs);
    expect(all).not.toContain('p@ss');
    expect(all).not.toContain('p%40ss');
    expect(logs.some((l) => l.message.includes('done dumping'))).toBe(true);
    expect(logs.some((l) => l.message.startsWith('['))).toBe(false);
    expect(logs.every((l) => l.source === 'mongodump')).toBe(true);
  });

  posixOnly('mongorestore : octets, bilan, échec avec dernière erreur', async () => {
    const { exe } = fakeTool('mongorestore', {
      mode: 'fixture',
      fixture: path.join(FIXTURES, 'mongorestore-100.16.1-duplicate.txt'),
      exitCode: 1,
    });
    const r = await runTool({ executable: exe, args: restoreArgs() });
    expect(r.outcome).toBe('failed');
    expect(r.exitCode).toBe(1);
    expect(r.summary).toEqual({ restored: 0, failed: 3 });
    expect(r.lastError).toContain('E11000');
    expect(r.collections[0]).toMatchObject({ ns: 'dbx_test_dst1.small', docs: 0, failures: 3, status: 'failed' });

    const { exe: exe2 } = fakeTool('mongorestore', {
      mode: 'fixture',
      fixture: path.join(FIXTURES, 'mongorestore-100.16.1-progress.txt'),
    });
    const tracker = new ProgressTracker({ bytesTotal: 284_948_004 });
    const { sink, progress } = collectSink();
    const ok = await runTool({ executable: exe2, args: restoreArgs(), tracker, sink });
    expect(ok.outcome).toBe('succeeded');
    expect(progress.map((p) => p.bytesDone)).toContain(133 * 1024 ** 2);
    const fractions = progress.map((p) => p.phaseFraction).filter((f): f is number => f !== null);
    expect(fractions.every((f, i) => f >= 0 && f <= 1 && (i === 0 || f >= (fractions[i - 1] ?? 0)))).toBe(true);
  });

  posixOnly('lignes coupées entre deux écritures', async () => {
    const { exe } = fakeTool('mongodump', { mode: 'chunks' });
    const tracker = new ProgressTracker();
    const r = await runTool({ executable: exe, args: dumpArgs(), tracker });
    expect(r.outcome).toBe('succeeded');
    expect(r.collections).toEqual([{ ns: 'd.c', docs: 10, failures: null, status: 'done' }]);
    expect(tracker.snapshot().docsDone).toBe(10);
  });

  posixOnly('annulation : SIGINT suffit quand l’outil s’arrête proprement', async () => {
    const { exe, dir } = fakeTool('mongodump', { mode: 'sigint' });
    const ac = new AbortController();
    const { sink, logs } = collectSink();
    const p = runTool({ executable: exe, args: dumpArgs(), signal: ac.signal, sink, termAfterMs: 5_000, killAfterMs: 8_000 });
    await waitFor(() => logs.some((l) => l.message.startsWith('writing')));
    ac.abort();
    const r = await p;
    expect(r.outcome).toBe('cancelled');
    expect(r.cancelRequested).toBe(true);
    expect(r.killSteps).toEqual(['SIGINT']);
    expect(r.exitCode).toBe(1);
    expect(r.lastError).toBe('received termination signal');
    expect(r.collections[0]?.status).toBe('failed');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'signals.json'), 'utf8'))).toEqual(['SIGINT']);
    expect(() => assertToolSucceeded(r)).toThrow(expect.objectContaining({ code: 'CANCELLED', message: 'mongodump annulé.' }));
  });

  posixOnly('journal : « Annulation demandée » pour l’utilisateur, « Arrêt de l’application » à l’arrêt de l’application', async () => {
    // Annulation par l'utilisateur.
    const user = fakeTool('mongodump', { mode: 'sigint' });
    const ac1 = new AbortController();
    const s1 = collectSink();
    const p1 = runTool({ executable: user.exe, args: dumpArgs(), signal: ac1.signal, sink: s1.sink, termAfterMs: 5_000, killAfterMs: 8_000 });
    await waitFor(() => s1.logs.some((l) => l.message.startsWith('writing')));
    ac1.abort();
    await p1;
    const userLines = s1.logs.filter((l) => l.source === 'app').map((l) => l.message);
    expect(userLines).toContain('Annulation demandée : arrêt de mongodump.');
    expect(userLines.join('\n')).not.toMatch(/Arrêt de l’application/);

    // Arrêt de l'application (registry.interrupt : raison OperationInterruptedError).
    const shut = fakeTool('mongorestore', { mode: 'sigint' });
    const ac2 = new AbortController();
    const s2 = collectSink();
    const p2 = runTool({ executable: shut.exe, args: restoreArgs(), signal: ac2.signal, sink: s2.sink, termAfterMs: 5_000, killAfterMs: 8_000 });
    await waitFor(() => s2.logs.some((l) => l.message.startsWith('writing')));
    ac2.abort(new OperationInterruptedError());
    const r2 = await p2;
    const shutLines = s2.logs.filter((l) => l.source === 'app').map((l) => l.message);
    expect(shutLines).toContain('Arrêt de l’application : arrêt de mongorestore.');
    expect(shutLines.join('\n')).not.toMatch(/Annulation|annul/i);
    expect(r2.outcome).toBe('cancelled');

    // Avant le lancement : même distinction, aucun processus.
    const ac3 = new AbortController();
    ac3.abort(new OperationInterruptedError());
    const before = fakeTool('mongodump', { mode: 'sigint' });
    const r3 = await runTool({ executable: before.exe, args: dumpArgs(), signal: ac3.signal });
    expect(r3.lastError).toBe('Arrêt de l’application avant le démarrage.');
    expect(fs.existsSync(path.join(before.dir, 'env.json'))).toBe(false);
  });

  posixOnly('annulation : escalade SIGINT → SIGTERM → SIGKILL si l’outil ignore les signaux', async () => {
    const { exe, dir } = fakeTool('mongodump', { mode: 'hang', ignore: ['SIGINT', 'SIGTERM'] });
    const ac = new AbortController();
    const { sink, logs } = collectSink();
    const p = runTool({ executable: exe, args: dumpArgs(), signal: ac.signal, sink, termAfterMs: 300, killAfterMs: 700 });
    await waitFor(() => logs.some((l) => l.message.startsWith('writing')));
    const t0 = Date.now();
    ac.abort();
    const r = await p;
    expect(r.outcome).toBe('cancelled');
    expect(r.killSteps).toEqual(['SIGINT', 'SIGTERM', 'SIGKILL']);
    expect(r.signal).toBe('SIGKILL');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(650);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'signals.json'), 'utf8'))).toEqual(['SIGINT', 'SIGTERM']);
  });

  posixOnly('annulation : SIGTERM suffit si seul SIGINT est ignoré', async () => {
    const { exe } = fakeTool('mongodump', { mode: 'hang', ignore: ['SIGINT'] });
    const ac = new AbortController();
    const { sink, logs } = collectSink();
    const p = runTool({ executable: exe, args: dumpArgs(), signal: ac.signal, sink, termAfterMs: 200, killAfterMs: 5_000 });
    await waitFor(() => logs.some((l) => l.message.startsWith('writing')));
    ac.abort();
    const r = await p;
    expect(r.killSteps).toEqual(['SIGINT', 'SIGTERM']);
    expect(r.outcome).toBe('cancelled');
  });

  posixOnly('comportement Windows (simulé) : arrêt immédiat par child.kill()', async () => {
    const { exe } = fakeTool('mongodump', { mode: 'hang', ignore: ['SIGINT'] });
    const ac = new AbortController();
    const { sink, logs } = collectSink();
    const p = runTool({ executable: exe, args: dumpArgs(), signal: ac.signal, sink, platform: 'win32' });
    await waitFor(() => logs.some((l) => l.message.startsWith('writing')));
    ac.abort();
    const r = await p;
    expect(r.killSteps).toEqual(['terminate']);
    expect(r.outcome).toBe('cancelled');
  });
});

async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('Condition non atteinte.');
    await new Promise((r) => setTimeout(r, 20));
  }
}
