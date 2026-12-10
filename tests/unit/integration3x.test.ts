import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, isApiErrorLike, toErrorResponse } from '@/server/http/apiErrors';
import { OperationCancelledError } from '@/server/operations/registry';
import { childrenDir, isOurTool, reapOrphanTools, trackChild, type ChildRecord } from '@/server/process/childRegistry';
import type { ToolsStatus } from '@/server/process/toolLocator';
import { getToolsStatus, invalidateToolsCache, TOOLS_CACHE_TTL_MS } from '@/server/process/toolsCache';
import { getDataPaths } from '@/server/config/paths';

/**
 * Raccords du lot 3X (côté serveur) :
 * - `ApiError` reconnue d'une copie de module à l'autre (empaquetages Next distincts) ;
 * - cache court de la détection des outils ;
 * - arrêt, au démarrage, des outils orphelins d'un serveur tué brutalement.
 */

describe('ApiError : reconnue quelle que soit la copie du module', () => {
  it('une ApiError d’une autre copie du module donne son statut et son code (pas 500)', async () => {
    vi.resetModules();
    const other = await import('@/server/http/apiErrors');
    expect(other.ApiError).not.toBe(ApiError); // bien deux copies distinctes
    const foreign = new other.ApiError(409, 'CONNECTION_NAME_TAKEN', 'A connection with this name already exists.');
    expect(foreign instanceof ApiError).toBe(true);
    expect(isApiErrorLike(foreign)).toBe(true);
    const res = toErrorResponse(foreign);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('CONNECTION_NAME_TAKEN');
  });

  it('les sous-classes gardent un instanceof strict ; une Error ordinaire reste une 500', async () => {
    const { MongoConnectionError } = await import('@/server/engines/mongodb/errorMapper');
    const plain = new ApiError(400, 'X', 'x');
    expect(plain instanceof MongoConnectionError).toBe(false);
    expect(new Error('boom') instanceof ApiError).toBe(false);
    expect(toErrorResponse(new Error('boom')).status).toBe(500);
    const fake = Object.assign(new Error('Operation cancelled.'), { name: 'OperationCancelledError' });
    expect(fake instanceof OperationCancelledError).toBe(true);
  });
});

describe('cache de détection des outils', () => {
  afterEach(() => invalidateToolsCache());
  const status = (n: number) => ({ ok: true, n }) as unknown as ToolsStatus;

  it('réutilise le résultat pendant la durée de vie, se renouvelle ensuite, avec refresh ou si toolsDir change', async () => {
    let calls = 0;
    let t = 1_000;
    const locate = async () => status(++calls);
    const env = { PATH: '/usr/bin' };
    const get = (o: { toolsDir?: string | null; refresh?: boolean } = {}) =>
      getToolsStatus({ toolsDir: o.toolsDir ?? null, refresh: o.refresh, env, now: () => t, locate });
    await Promise.all([get(), get()]);
    expect(calls).toBe(1); // appels simultanés : une seule détection
    t += TOOLS_CACHE_TTL_MS - 1;
    await get();
    expect(calls).toBe(1);
    t += 2;
    await get();
    expect(calls).toBe(2);
    await get({ refresh: true });
    expect(calls).toBe(3);
    await get({ toolsDir: '/opt/tools' });
    expect(calls).toBe(4);
    invalidateToolsCache();
    await get({ toolsDir: '/opt/tools' });
    expect(calls).toBe(5);
  });

  it('un échec n’est pas mis en cache', async () => {
    let calls = 0;
    const locate = async () => {
      calls++;
      if (calls === 1) throw new Error('boom');
      return status(calls);
    };
    await expect(getToolsStatus({ toolsDir: null, env: {}, locate })).rejects.toThrow('boom');
    await getToolsStatus({ toolsDir: null, env: {}, locate });
    expect(calls).toBe(2);
  });
});

describe('outils orphelins d’un serveur tué brutalement', () => {
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
    children.length = 0;
  });

  /** PID d'un processus déjà terminé (propriétaire « mort »). */
  async function deadPid(): Promise<number> {
    const p = spawn(process.execPath, ['-e', '0']);
    await new Promise((r) => p.on('exit', r));
    return p.pid as number;
  }

  /** Faux outil : processus Node de longue durée avec un argument `--config=<fichier>`. */
  function fakeTool(configFile: string): ChildProcess {
    const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--', `--config=${configFile}`], { stdio: 'ignore' });
    children.push(c);
    return c;
  }

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('isOurTool : exécutable ET fichier --config exacts exigés (chemins avec espaces compris)', () => {
    const rec: ChildRecord = {
      pid: 1,
      tool: 'mongodump',
      executable: '/opt/tools/mongodump',
      configFile: '/Users/x/Application Support/DataBridge/tmp/op1/tool.conf',
      ownerPid: 2,
      startedAt: '',
    };
    const good = `/opt/tools/mongodump --config=${rec.configFile} --db=a --archive=/x --gzip`;
    expect(isOurTool(good, rec)).toBe(true);
    expect(isOurTool(`/opt/tools/mongodump --config=${rec.configFile}`, rec)).toBe(true);
    expect(isOurTool(`/opt/tools/mongodump --config=${rec.configFile}.other --db=a`, rec)).toBe(false);
    expect(isOurTool(`/usr/bin/other --config=${rec.configFile}`, rec)).toBe(false);
    expect(isOurTool(null, rec)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'au démarrage : arrête l’outil vérifié dont le serveur a disparu, épargne un PID non vérifiable',
    async () => {
      const tmp = path.join(getDataPaths().tmpDir, 'reap-test');
      fs.mkdirSync(tmp, { recursive: true });
      const ours = fakeTool(path.join(tmp, 'ours.conf'));
      const stranger = fakeTool(path.join(tmp, 'stranger.conf'));
      await new Promise((r) => setTimeout(r, 200));
      const owner = await deadPid();

      // Fiche de « notre » outil, écrite comme le fait le runner, puis réattribuée au serveur mort.
      trackChild({ pid: ours.pid!, tool: 'mongodump', executable: process.execPath, args: ['-e', 'x', `--config=${path.join(tmp, 'ours.conf')}`] });
      // Fiche d'un PID dont la ligne de commande ne correspond PAS (PID réutilisé par un autre programme).
      trackChild({ pid: stranger.pid!, tool: 'mongodump', executable: process.execPath, args: [`--config=${path.join(tmp, 'other.conf')}`] });
      for (const pid of [ours.pid!, stranger.pid!]) {
        const file = path.join(childrenDir(), `${pid}.json`);
        const rec = JSON.parse(fs.readFileSync(file, 'utf8')) as ChildRecord;
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        fs.writeFileSync(file, JSON.stringify({ ...rec, ownerPid: owner }));
      }

      const res = await reapOrphanTools({ graceMs: 3_000 });
      expect(res.stopped).toEqual([ours.pid]);
      await new Promise((r) => setTimeout(r, 200));
      expect(alive(ours.pid!)).toBe(false);
      expect(alive(stranger.pid!)).toBe(true);
      expect(fs.readdirSync(childrenDir())).toEqual([]);
    },
    15_000,
  );

  it('une fiche dont le serveur propriétaire est vivant n’est pas touchée ; la fiche disparaît à la fin de l’outil', async () => {
    const remove = trackChild({ pid: 999_999, tool: 'mongorestore', executable: '/x/mongorestore', args: ['--config=/tmp/x.conf'] });
    const file = path.join(childrenDir(), '999999.json');
    expect(fs.existsSync(file)).toBe(true);
    const res = await reapOrphanTools();
    expect(res.stopped).toEqual([]);
    expect(fs.existsSync(file)).toBe(true); // propriétaire = ce processus
    remove();
    expect(fs.existsSync(file)).toBe(false);
  });
});
