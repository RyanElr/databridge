import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as idRoute from '@/app/api/backups/[id]/route';
import * as downloadRoute from '@/app/api/backups/[id]/download/route';
import * as ticketRoute from '@/app/api/backups/[id]/download-ticket/route';
import * as verifyRoute from '@/app/api/backups/[id]/verify/route';
import * as importRoute from '@/app/api/backups/import/route';
import * as listRoute from '@/app/api/backups/route';
import { MAX_ARCHIVE_NAMESPACES } from '@/server/backup/archiveInspect';
import { importArchive } from '@/server/backup/importService';
import { backupDir } from '@/server/backup/shared';
import { getDataPaths } from '@/server/config/paths';
import { getListenPort } from '@/server/http/localOrigin';
import { getRuntime, resetRuntimeForTests } from '@/server/runtime';
import { modeOf } from '@/server/security/fsPerms';
import type { BackupRecord } from '@/server/types';
import { buildArchive, buildArchiveRaw, chunkedStream, multipartBody } from '../helpers/backupArchive';
import { sessionCookie } from '../helpers/session';

const HOST = () => `127.0.0.1:${getListenPort()}`;
const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) });

function request(method: string, url: string, opts: { body?: unknown; headers?: Record<string, string>; raw?: BodyInit } = {}) {
  const headers: Record<string, string> = { host: HOST(), cookie: sessionCookie(), 'x-dbx-token': getRuntime().csrfToken, ...(opts.headers ?? {}) };
  if (method !== 'GET' && !headers['content-type']) headers['content-type'] = 'application/json';
  return new Request(`http://${HOST()}${url}`, {
    method,
    headers,
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    ...(opts.raw instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit);
}

async function json<T = Record<string, unknown>>(res: Response): Promise<{ status: number; body: { ok: boolean; data: T; error?: { code: string } } }> {
  return { status: res.status, body: (await res.json()) as { ok: boolean; data: T; error?: { code: string } } };
}

const archive = buildArchive([
  { db: 'dbx_test_files', collection: 'c1', docs: [{ _id: 1 }, { _id: 2 }] },
  { db: 'dbx_test_files', collection: 'c2', docs: [{ _id: 'x', v: 1 }] },
]);

function addRecord(file: string, overrides: Partial<BackupRecord> = {}): BackupRecord {
  const buf = fs.readFileSync(file);
  const rec: BackupRecord = {
    id: crypto.randomUUID(),
    db: 'dbx_test_files',
    collections: 'all',
    filePath: file,
    sizeBytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    gzip: true,
    createdAt: new Date().toISOString(),
    durationMs: 1,
    origin: 'backup',
    toolVersion: '100.16.1',
    status: 'ok',
    ...overrides,
  };
  return getRuntime().history().backups.create(rec);
}

function placeArchive(buf: Buffer = archive): string {
  const f = path.join(backupDir(), `${crypto.randomUUID()}.archive.gz`);
  fs.writeFileSync(f, buf, { mode: 0o600 });
  return f;
}

const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dbx-outside-'));

afterAll(() => {
  resetRuntimeForTests();
  fs.rmSync(outside, { recursive: true, force: true });
});

beforeEach(() => {
  vi.useRealTimers();
});

describe('backups API (files only)', () => {
  it('lists backups without absolute paths', async () => {
    const f = placeArchive();
    const rec = addRecord(f);
    const { status, body } = await json<{ id: string; fileName: string; filePath?: string }[]>(
      await listRoute.GET(request('GET', '/api/backups')),
    );
    expect(status).toBe(200);
    const item = body.data.find((b) => b.id === rec.id);
    expect(item?.fileName).toBe(path.basename(f));
    expect(item?.filePath).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(getDataPaths().dataDir);
  });

  it('verify: ok, corrupted after alteration, missing after removal', async () => {
    const f = placeArchive();
    const rec = addRecord(f);
    let r = await json<{ status: string; inspection: { namespaces: unknown[] } }>(
      await verifyRoute.POST(request('POST', `/api/backups/${rec.id}/verify`), ctx({ id: rec.id })),
    );
    expect(r.body.data.status).toBe('ok');
    expect(r.body.data.inspection.namespaces).toHaveLength(2);

    const buf = fs.readFileSync(f);
    const pos = Math.floor(buf.length / 2);
    buf[pos] = (buf[pos] as number) ^ 0x55;
    fs.writeFileSync(f, buf);
    r = await json(await verifyRoute.POST(request('POST', `/api/backups/${rec.id}/verify`), ctx({ id: rec.id })));
    expect(r.body.data.status).toBe('corrupted');
    expect(getRuntime().history().backups.get(rec.id)?.status).toBe('corrupted');

    fs.rmSync(f);
    r = await json(await verifyRoute.POST(request('POST', `/api/backups/${rec.id}/verify`), ctx({ id: rec.id })));
    expect(r.body.data.status).toBe('missing');
  });

  it('download ticket is single use and streams the exact file', async () => {
    const f = placeArchive();
    const rec = addRecord(f);
    const t = await json<{ ticket: string; url: string }>(
      await ticketRoute.POST(request('POST', `/api/backups/${rec.id}/download-ticket`), ctx({ id: rec.id })),
    );
    expect(t.status).toBe(201);
    const url = t.body.data.url;
    const res = await downloadRoute.GET(request('GET', url, { headers: { 'x-dbx-token': '' } }), ctx({ id: rec.id }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/attachment; filename="dbx_test_files-/);
    expect(Buffer.from(await res.arrayBuffer()).equals(fs.readFileSync(f))).toBe(true);

    const again = await downloadRoute.GET(request('GET', url), ctx({ id: rec.id }));
    expect(again.status).toBe(403);
  });

  it('download ticket expires after 60 s and is bound to its backup', async () => {
    const f = placeArchive();
    const rec = addRecord(f);
    const other = addRecord(placeArchive());
    const t1 = await json<{ ticket: string }>(await ticketRoute.POST(request('POST', `/api/backups/${rec.id}/download-ticket`), ctx({ id: rec.id })));
    const wrong = await downloadRoute.GET(
      request('GET', `/api/backups/${other.id}/download?ticket=${t1.body.data.ticket}`),
      ctx({ id: other.id }),
    );
    expect(wrong.status).toBe(403);

    vi.useFakeTimers({ toFake: ['Date'] });
    const t2 = await json<{ ticket: string }>(await ticketRoute.POST(request('POST', `/api/backups/${rec.id}/download-ticket`), ctx({ id: rec.id })));
    vi.setSystemTime(Date.now() + 61_000);
    const late = await downloadRoute.GET(
      request('GET', `/api/backups/${rec.id}/download?ticket=${t2.body.data.ticket}`),
      ctx({ id: rec.id }),
    );
    expect(late.status).toBe(403);
  });

  it('never serves or deletes a file outside the backups folder', async () => {
    const f = path.join(outside, 'secret.archive.gz');
    fs.writeFileSync(f, archive);
    const rec = addRecord(f);
    const t = await ticketRoute.POST(request('POST', `/api/backups/${rec.id}/download-ticket`), ctx({ id: rec.id }));
    expect(t.status).toBe(409);
    const del = await idRoute.DELETE(request('DELETE', `/api/backups/${rec.id}`, { body: { confirmation: rec.db } }), ctx({ id: rec.id }));
    expect(del.status).toBe(409);
    expect(fs.existsSync(f)).toBe(true);

    // Lien symbolique dans le dossier des sauvegardes vers un fichier extérieur : refusé aussi.
    const link = path.join(backupDir(), `${crypto.randomUUID()}.archive.gz`);
    fs.symlinkSync(f, link);
    const rec2 = addRecord(link);
    const t2 = await ticketRoute.POST(request('POST', `/api/backups/${rec2.id}/download-ticket`), ctx({ id: rec2.id }));
    expect(t2.status).toBe(409);
  });

  it('rejects malformed tickets and ids', async () => {
    const bad = await downloadRoute.GET(request('GET', '/api/backups/xxxxxxxx/download?ticket=short'), ctx({ id: 'xxxxxxxx' }));
    expect(bad.status).toBe(400);
    const traversal = await idRoute.GET(request('GET', '/api/backups/..%2F..%2Fetc'), ctx({ id: '../../etc' }));
    expect(traversal.status).toBe(400);
  });

  it('delete requires the typed confirmation, then removes the file and the record', async () => {
    const f = placeArchive();
    const rec = addRecord(f);
    const no = await idRoute.DELETE(request('DELETE', `/api/backups/${rec.id}`, { body: { confirmation: 'nope' } }), ctx({ id: rec.id }));
    expect(no.status).toBe(422);
    expect(fs.existsSync(f)).toBe(true);
    const yes = await json<{ fileRemoved: boolean }>(
      await idRoute.DELETE(request('DELETE', `/api/backups/${rec.id}`, { body: { confirmation: rec.db } }), ctx({ id: rec.id })),
    );
    expect(yes.status).toBe(200);
    expect(yes.body.data.fileRemoved).toBe(true);
    expect(fs.existsSync(f)).toBe(false);
    expect(getRuntime().history().backups.get(rec.id)).toBeNull();
  });
});

describe('archive import (streaming multipart)', () => {
  it('imports an archive in 0600, records SHA-256 and lists namespaces', async () => {
    const { body, contentType } = multipartBody(archive);
    const res = await importRoute.POST(
      request('POST', '/api/backups/import', {
        raw: chunkedStream(body, 333),
        headers: { 'content-type': contentType, 'idempotency-key': `imp_${crypto.randomUUID()}` },
      }),
    );
    const r = await json<{ backup: { id: string; sha256: string; origin: string; db: string; fileName: string }; inspection: { databases: string[]; namespaces: { collection: string; documents: number }[] } }>(res);
    expect(r.status).toBe(201);
    expect(r.body.data.backup.origin).toBe('import');
    expect(r.body.data.backup.db).toBe('dbx_test_files');
    expect(r.body.data.backup.sha256).toBe(crypto.createHash('sha256').update(archive).digest('hex'));
    expect(r.body.data.inspection.namespaces.map((n) => [n.collection, n.documents])).toEqual([
      ['c1', 2],
      ['c2', 1],
    ]);
    const rec = getRuntime().history().backups.get(r.body.data.backup.id) as BackupRecord;
    expect(modeOf(rec.filePath)).toBe(0o600);
    expect(fs.readFileSync(rec.filePath).equals(archive)).toBe(true);
    expect(fs.readdirSync(backupDir()).some((n) => n.endsWith('.partial'))).toBe(false);
  });

  it('double submission returns the same operation', async () => {
    const key = `imp_${crypto.randomUUID()}`;
    const mk = () => {
      const { body, contentType } = multipartBody(archive);
      return request('POST', '/api/backups/import', { raw: body, headers: { 'content-type': contentType, 'idempotency-key': key } });
    };
    const a = await json<{ opId: string; backup: { id: string } }>(await importRoute.POST(mk()));
    const b = await json<{ opId: string; created: boolean; backup: { id: string } }>(await importRoute.POST(mk()));
    expect(b.body.data.opId).toBe(a.body.data.opId);
    expect(b.body.data.created).toBe(false);
    expect(b.body.data.backup.id).toBe(a.body.data.backup.id);
  });

  it('refuses an invalid archive and leaves no file behind', async () => {
    const before = fs.readdirSync(backupDir()).length;
    const { body, contentType } = multipartBody(Buffer.from('definitely not gzip'));
    const res = await importRoute.POST(
      request('POST', '/api/backups/import', { raw: body, headers: { 'content-type': contentType, 'idempotency-key': `imp_${crypto.randomUUID()}` } }),
    );
    const r = await json(res);
    expect(r.status).toBe(422);
    expect(r.body.error?.code).toBe('ARCHIVE_INVALID');
    expect(fs.readdirSync(backupDir()).length).toBe(before);
  });

  it('enforces the configurable size limit while streaming', async () => {
    const prev = process.env.DATABRIDGE_IMPORT_MAX_BYTES;
    process.env.DATABRIDGE_IMPORT_MAX_BYTES = '100';
    try {
      const before = fs.readdirSync(backupDir()).length;
      const { body, contentType } = multipartBody(archive);
      // Sans Content-Length (flux) : la limite est appliquée pendant la lecture.
      const req = request('POST', '/api/backups/import', {
        raw: chunkedStream(body, 50),
        headers: { 'content-type': contentType, 'idempotency-key': `imp_${crypto.randomUUID()}` },
      });
      await expect(importArchive(req, `imp_${crypto.randomUUID()}`)).rejects.toMatchObject({ status: 413 });
      expect(fs.readdirSync(backupDir()).length).toBe(before);
    } finally {
      if (prev === undefined) delete process.env.DATABRIDGE_IMPORT_MAX_BYTES;
      else process.env.DATABRIDGE_IMPORT_MAX_BYTES = prev;
    }
  });

  it('requires an Idempotency-Key and the session token', async () => {
    const { body, contentType } = multipartBody(archive);
    const noKey = await importRoute.POST(request('POST', '/api/backups/import', { raw: body, headers: { 'content-type': contentType } }));
    expect(noKey.status).toBe(428);
    const noToken = await importRoute.POST(
      request('POST', '/api/backups/import', { raw: body, headers: { 'content-type': contentType, 'idempotency-key': 'abcdefgh1', 'x-dbx-token': 'bad' } }),
    );
    expect(noToken.status).toBe(403);
  });

  it('import (hors proxy) : 401 sans cookie de session, même avec le bon jeton', async () => {
    const { body, contentType } = multipartBody(archive);
    for (const cookie of ['', 'dbx_session_4999=bad']) {
      const res = await importRoute.POST(
        request('POST', '/api/backups/import', { raw: body, headers: { cookie, 'content-type': contentType, 'idempotency-key': `imp_${crypto.randomUUID()}` } }),
      );
      expect(res.status, cookie).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('refuse proprement une archive hostile (trop d’espaces de noms), rien n’est enregistré', async () => {
    const many = Array.from({ length: MAX_ARCHIVE_NAMESPACES + 1 }, (_, i) => ({ db: 'dbx_test_hostile', collection: `c${i}`, docs: [] }));
    const hostile = zlib.gzipSync(buildArchiveRaw(many));
    const before = fs.readdirSync(backupDir()).length;
    const listBefore = getRuntime().history().backups.list().length;
    const { body, contentType } = multipartBody(hostile);
    const req = request('POST', '/api/backups/import', { raw: body, headers: { 'content-type': contentType } });
    const err = await importArchive(req, `imp_${crypto.randomUUID()}`).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 422, code: 'ARCHIVE_INVALID' });
    expect(String((err as Error).message)).toContain('Trop d’espaces de noms dans l’archive');
    expect((err as Error).message.length).toBeLessThan(2000);
    expect(fs.readdirSync(backupDir()).length).toBe(before);
    expect(getRuntime().history().backups.list().length).toBe(listBefore);
  });
});
