import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Binary, Code, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp, UUID, type Document, type MongoClient } from 'mongodb';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import * as connectionIdRoute from '@/app/api/connections/[id]/route';
import * as connectionsRoute from '@/app/api/connections/route';
import * as backupIdRoute from '@/app/api/backups/[id]/route';
import * as verifyRoute from '@/app/api/backups/[id]/verify/route';
import * as importRoute from '@/app/api/backups/import/route';
import * as backupsRoute from '@/app/api/backups/route';
import * as restoreDetailRoute from '@/app/api/restores/[opId]/route';
import * as dryRunRoute from '@/app/api/restores/dry-run/route';
import * as restoresRoute from '@/app/api/restores/route';
import * as operationDetailRoute from '@/app/api/operations/[id]/route';
import type { OperationDetail } from '@/app/api/operations/_lib/service';
import * as shared from '@/server/backup/shared';
import { startDestinationPoller } from '@/server/engines/mongodb/destinationPoller';
import { ProgressTracker } from '@/server/operations/progress';
import { resetClientPoolForTests } from '@/server/engines/mongodb/clientPool';
import { getDataPaths } from '@/server/config/paths';
import { getListenPort } from '@/server/http/localOrigin';
import { getRuntime, resetRuntimeForTests } from '@/server/runtime';
import { createSecretManager, SessionSecretStore, setSecretManagerForTests, type SecretStore } from '@/server/secrets';
import { modeOf } from '@/server/security/fsPerms';
import { clearRegisteredSecrets, secretVariants } from '@/server/security/redact';
import type { BackupRecord, Operation, VerificationReport } from '@/server/types';
import { buildArchive, multipartBody } from '../helpers/backupArchive';
import { clusterTime, dbFingerprint, oplogWritesSince } from '../helpers/backupFingerprint';
import { dropTestDb, randomTestDbName } from '../helpers/randomDb';
import { createTestUser, startReplSet, type TestReplSet } from '../helpers/replsets';
import { describeWithTools } from '../helpers/toolsAvailable';
import { sessionCookie } from '../helpers/session';

// Espace disque libre : mesure réelle par défaut, rendue « non mesurable » dans un test dédié.
vi.mock('@/server/backup/shared', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/server/backup/shared')>();
  return { ...mod, freeBytes: vi.fn(mod.freeBytes) };
});

/**
 * Sauvegarde / import / restauration de bout en bout : vrais mongodump / mongorestore
 * (DATABRIDGE_TOOLS_DIR), replica set local mongodb-memory-server avec authentification,
 * bases `dbx_test_<aléatoire>` uniquement, mot de passe à caractères spéciaux.
 */

const PWD = `p@ss:w/rd%#?&"'\\ é`;
const USER = 'dbx_backup_user';
const BIG_DOCS = 400_000;

let rs: TestReplSet;
let admin: MongoClient;
let connectionId: string;
const srcDb = randomTestDbName();
const bigDb = randomTestDbName();
const dest = Array.from({ length: 11 }, () => randomTestDbName());
/** Base avec `system.js` et une vue utilisant `$function` (CYB-007). */
const jsDb = randomTestDbName();
const dupDb = randomTestDbName();
const responses: string[] = [];
const consoleLines: string[] = [];

const HOST = () => `127.0.0.1:${getListenPort()}`;
const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) });

function request(method: string, url: string, opts: { body?: unknown; headers?: Record<string, string>; raw?: BodyInit } = {}) {
  const headers: Record<string, string> = { host: HOST(), cookie: sessionCookie(), 'x-dbx-token': getRuntime().csrfToken, ...(opts.headers ?? {}) };
  if (method !== 'GET' && !headers['content-type']) headers['content-type'] = 'application/json';
  return new Request(`http://${HOST()}${url}`, {
    method,
    headers,
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
}

interface Envelope<T> {
  ok: boolean;
  data: T;
  error?: { code: string; message: string; details?: unknown };
}

async function call<T>(res: Response | Promise<Response>): Promise<{ status: number; body: Envelope<T> }> {
  const r = await res;
  const text = await r.text();
  responses.push(text);
  return { status: r.status, body: JSON.parse(text) as Envelope<T> };
}

const key = () => `k_${crypto.randomUUID()}`;

function fakeKeyring(): SecretStore {
  const backing = new SessionSecretStore();
  return { kind: 'keyring', get: (a) => backing.get(a), set: (a, v) => backing.set(a, v), delete: (a) => backing.delete(a) };
}

async function settle(opId: string): Promise<Operation> {
  const p = getRuntime().registry().whenSettled(opId);
  if (!p) throw new Error('operation unknown');
  return p;
}

function opTmpExists(opId: string): boolean {
  return fs.existsSync(path.join(getDataPaths().tmpDir, opId));
}

async function startBackup(body: Record<string, unknown>, k = key()) {
  return call<{ opId: string; created: boolean; operation: Operation }>(
    backupsRoute.POST(request('POST', '/api/backups', { body: { connectionId, ...body }, headers: { 'idempotency-key': k } })),
  );
}

function backupOfOp(opId: string): BackupRecord {
  const rec = getRuntime().history().backups.list({ limit: 1000 }).find((b) => b.opId === opId);
  if (!rec) throw new Error('no backup for op');
  return rec;
}

interface DryRun {
  id: string;
  planHash: string;
  blocking: boolean;
  checks: { id: string; status: string; detail: string }[];
  collections: { source: string; target: string; count: number }[];
}

async function dryRun(body: Record<string, unknown>) {
  return call<DryRun>(dryRunRoute.POST(request('POST', '/api/restores/dry-run', { body })));
}

async function startRestore(body: Record<string, unknown>, k = key()) {
  return call<{ opId: string; created: boolean; operation: Operation }>(
    restoresRoute.POST(request('POST', '/api/restores', { body, headers: { 'idempotency-key': k } })),
  );
}

async function operationDetail(opId: string) {
  return call<OperationDetail>(operationDetailRoute.GET(request('GET', `/api/operations/${opId}`), ctx({ id: opId })));
}

/** Événements `progress` publiés pendant une étape donnée (entre son événement `phase` et le suivant). */
function progressDuring(opId: string, phase: string) {
  const out: { phaseFraction: number | null; bytesDone: number; bytesTotal: number | null; docsDone: number }[] = [];
  let inside = false;
  for (const e of getRuntime().bus.eventsSince(opId, 0).events) {
    if (e.type === 'phase') inside = e.phase === phase;
    else if (inside && e.type === 'progress') out.push(e.progress);
  }
  return out;
}

async function restoreDetail(opId: string) {
  return call<{ operation: Operation; verification: VerificationReport | null }>(
    restoreDetailRoute.GET(request('GET', `/api/restores/${opId}`), ctx({ opId })),
  );
}

/** Documents bruts triés par _id (comparaison octet par octet). */
async function rawDocs(db: string, coll: string): Promise<string[]> {
  const docs = await admin.db(db).collection(coll).find({}, { raw: true }).sort({ _id: 1 }).toArray();
  return docs.map((d) => Buffer.from(d as unknown as Uint8Array).toString('hex'));
}

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
}

function typedDoc(i: number): Document {
  return {
    _id: new ObjectId(),
    code: `C${i}`,
    int: new Int32(i),
    dbl: new Double(i + 0.5),
    long: Long.fromString('9007199254740993'),
    dec: Decimal128.fromString(`${i}.000000000000000000000000000001`),
    date: new Date(Date.UTC(2020, 0, 1, 0, 0, i)),
    bin: new Binary(crypto.randomBytes(16)),
    uuid: new UUID(),
    ts: new Timestamp({ t: 1_700_000_000 + i, i: 3 }),
    sub: { a: { b: [1, 'two', { c: null }] }, flag: i % 2 === 0 },
    re: /ab+c/i,
    min: new MinKey(),
    max: new MaxKey(),
    tags: ['x', 'y'],
    nothing: null,
  };
}

async function seed(): Promise<void> {
  const db = admin.db(srcDb);
  await db.collection('typed').insertMany(Array.from({ length: 60 }, (_, i) => typedDoc(i)));
  await db.collection('typed').createIndex({ code: 1 }, { unique: true, name: 'code_unique' });
  await db.collection('typed').createIndex({ 'sub.flag': 1, int: -1 }, { name: 'flag_int' });
  await db.collection('typed').createIndex({ date: 1 }, { expireAfterSeconds: 10 * 365 * 24 * 3600, name: 'date_ttl' });
  await db.collection('typed').createIndex({ dbl: 1 }, { partialFilterExpression: { int: { $gt: 10 } }, name: 'dbl_partial' });
  await db.createCollection('validated', {
    validator: { $jsonSchema: { bsonType: 'object', required: ['amount'], properties: { amount: { bsonType: 'int' } } } },
    validationLevel: 'strict',
    validationAction: 'error',
  });
  await db.collection('validated').insertMany([1, 2, 3, 4, 5].map((n) => ({ amount: new Int32(n * 10) })));
  await db.createCollection('capped', { capped: true, size: 8192, max: 50 });
  await db.collection('capped').insertMany(Array.from({ length: 20 }, (_, i) => ({ seq: i })));
  await db.createCollection('typed_view', { viewOn: 'typed', pipeline: [{ $project: { code: 1 } }] });

  const js = admin.db(jsDb);
  await js.collection<{ _id: unknown; [k: string]: unknown }>('items').insertMany([{ _id: 1, v: 'a' }, { _id: 2, v: 'b' }]);
  await js.createCollection('js_view', {
    viewOn: 'items',
    pipeline: [{ $match: { $expr: { $function: { body: 'function(v) { return v !== null; }', args: ['$v'], lang: 'js' } } } }],
  });
  // Fonction JavaScript stockée : mongodump 100.16.1 l'archive et mongorestore la restaurerait.
  await js.collection<{ _id: unknown; [k: string]: unknown }>('system.js').insertOne({ _id: 'dbxTestFn', value: new Code('function() { return 1; }') });

  const big = admin.db(bigDb).collection('bulk');
  for (let b = 0; b < BIG_DOCS / 20_000; b++) {
    await big.insertMany(
      Array.from({ length: 20_000 }, (_, i) => ({ n: b * 20_000 + i, payload: crypto.randomBytes(150).toString('base64') })),
      { ordered: false },
    );
  }
}

describeWithTools('backup, import and restore (real tools, local replica set)', () => {
  let fullBackup: BackupRecord;
  let partialBackup: BackupRecord;
  let bigBackup: BackupRecord;

  beforeAll(async () => {
    clearRegisteredSecrets();
    rs = await startReplSet({ auth: true });
    admin = await rs.admin();
    await createTestUser(rs, {
      username: USER,
      password: PWD,
      roles: [
        { role: 'read', db: srcDb },
        { role: 'read', db: bigDb },
        { role: 'read', db: jsDb },
        ...[...dest, dupDb].flatMap((db) => [
          { role: 'readWrite', db },
          { role: 'dbAdmin', db },
        ]),
      ],
    });
    await seed();
    setSecretManagerForTests(createSecretManager({ keyring: fakeKeyring(), session: new SessionSecretStore() }));
    for (const m of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        consoleLines.push(args.map(String).join(' '));
      });
    }
    const created = await call<{ id: string }>(
      connectionsRoute.POST(
        request('POST', '/api/connections', {
          body: {
            mode: 'fields',
            name: 'Backup test cluster',
            scheme: 'mongodb',
            hosts: [`127.0.0.1:${rs.port}`],
            username: USER,
            authSource: 'admin',
            tls: { enabled: false },
            options: { replicaSet: rs.setName },
            password: PWD,
            secretStorage: 'keyring',
          },
        }),
      ),
    );
    expect(created.status).toBe(201);
    connectionId = created.body.data.id;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await resetClientPoolForTests();
    setSecretManagerForTests(null);
    resetRuntimeForTests();
    if (admin) {
      for (const db of [srcDb, bigDb, dupDb, jsDb, ...dest]) await dropTestDb(admin, db).catch(() => {});
    }
    await rs?.stop();
  });

  it('full backup: archive 0600 + SHA-256, source strictly unchanged, single opId on double submission', async () => {
    const before = await dbFingerprint(admin, srcDb);
    const since = await clusterTime(admin);
    const k = key();
    const [a, b] = await Promise.all([startBackup({ db: srcDb }, k), startBackup({ db: srcDb }, k)]);
    expect(a.status).toBe(202);
    expect(b.body.data.opId).toBe(a.body.data.opId);
    expect([a.body.data.created, b.body.data.created].filter(Boolean)).toHaveLength(1);
    const op = await settle(a.body.data.opId);
    expect(op.status, JSON.stringify(op.error)).toBe('succeeded');
    const again = await startBackup({ db: srcDb }, k);
    expect(again.body.data.opId).toBe(a.body.data.opId);
    expect(again.body.data.created).toBe(false);

    fullBackup = backupOfOp(op.id);
    expect(fullBackup.status).toBe('ok');
    expect(fullBackup.origin).toBe('backup');
    expect(fullBackup.collections).toBe('all');
    expect(modeOf(fullBackup.filePath)).toBe(0o600);
    const buf = fs.readFileSync(fullBackup.filePath);
    expect(fullBackup.sizeBytes).toBe(buf.length);
    expect(fullBackup.sha256).toBe(crypto.createHash('sha256').update(buf).digest('hex'));
    expect(opTmpExists(op.id)).toBe(false);
    expect(fs.readdirSync(path.dirname(fullBackup.filePath)).some((n) => n.endsWith('.partial'))).toBe(false);

    // Source strictement inchangée et aucune écriture émise vers elle.
    expect(await dbFingerprint(admin, srcDb)).toBe(before);
    expect(await oplogWritesSince(admin, srcDb, since)).toBe(0);

    const detail = await call<{ backup: { filePath?: string; fileName: string }; inspection: { namespaces: { collection: string; documents: number; type: string }[] } }>(
      backupIdRoute.GET(request('GET', `/api/backups/${fullBackup.id}`), ctx({ id: fullBackup.id })),
    );
    expect(detail.body.data.backup.filePath).toBeUndefined();
    const ns = Object.fromEntries(detail.body.data.inspection.namespaces.map((n) => [n.collection, n]));
    expect(ns.typed?.documents).toBe(60);
    expect(ns.validated?.documents).toBe(5);
    expect(ns.capped?.documents).toBe(20);
    expect(ns.typed_view?.type).toBe('view');

    // Volume enregistré pour l'historique : documents et octets BSON lus (inspection de l'archive).
    const stored = getRuntime().history().operations.get(op.id)!;
    expect(stored.docsDone).toBe(60 + 5 + 20);
    expect(stored.bytesDone).toBeGreaterThan(0);
  });

  it('restores the full backup under a new name: BSON types, indexes, validator, capped and view preserved', async () => {
    const target = dest[0] as string;
    const request0 = { backupId: fullBackup.id, archiveDb: srcDb, destination: { connectionId, db: target }, verify: 'deep' };
    const dr = await dryRun(request0);
    expect(dr.status).toBe(200);
    expect(dr.body.data.blocking, JSON.stringify(dr.body.data.checks)).toBe(false);
    expect(dr.body.data.collections.map((c) => c.target).sort()).toEqual(
      ['capped', 'typed', 'typed_view', 'validated'].map((c) => `${target}.${c}`),
    );

    const wrongConfirm = await startRestore({ dryRunId: dr.body.data.id, planHash: dr.body.data.planHash, confirmation: srcDb });
    expect(wrongConfirm.status).toBe(422);
    const wrongHash = await startRestore({ dryRunId: dr.body.data.id, planHash: 'a'.repeat(64), confirmation: target });
    expect(wrongHash.status).toBe(409);
    expect(await admin.db(target).listCollections().toArray()).toHaveLength(0);

    const started = await startRestore({ dryRunId: dr.body.data.id, planHash: dr.body.data.planHash, confirmation: target });
    expect(started.status).toBe(202);
    const op = await settle(started.body.data.opId);
    expect(op.status, JSON.stringify(op.error)).toBe('succeeded');
    expect(op.destState).toBe('complete');
    expect(opTmpExists(op.id)).toBe(false);
    // Volume transféré (tableau de bord) : renseigné même sans ligne de progression de l'outil.
    const storedOp = getRuntime().history().operations.get(op.id)!;
    expect(storedOp.docsDone).toBe(60 + 5 + 20);
    expect(storedOp.bytesDone).toBeGreaterThan(0);
    // Volume pendant la restauration : jamais une fraction figée à 0 ; une fois chaque collection
    // annoncée terminée par mongorestore, son volume mesuré (archive) est compté.
    const during = progressDuring(op.id, 'restoring');
    expect(during.length).toBeGreaterThan(0);
    expect(during[0]?.phaseFraction).toBeNull(); // aucune mesure encore : barre indéterminée
    const last = during[during.length - 1]!;
    expect(last.bytesTotal).toBeGreaterThan(0);
    expect(last.bytesDone).toBe(last.bytesTotal);
    expect(last.phaseFraction).toBe(1);
    expect(storedOp.phase).toBe('verifying');

    const detail = await restoreDetail(op.id);
    const report = detail.body.data.verification as VerificationReport;
    expect(report.result, JSON.stringify(report.checks.filter((c) => c.status !== 'pass'))).toBe('passed');
    expect(report.sourceUnchanged).toBe('yes');
    expect(report.checks.find((c) => c.id === 'content:typed')?.status).toBe('pass');
    expect(report.checks.find((c) => c.id === 'count:typed_view')?.status).toBe('skipped');

    // Contrôles indépendants du rapport.
    for (const c of ['typed', 'validated', 'capped']) expect(await rawDocs(target, c)).toEqual(await rawDocs(srcDb, c));
    const opts = async (db: string) =>
      Object.fromEntries(
        (await admin.db(db).listCollections().toArray()).map((i) => {
          const o = { ...((i as Document).options as Document) };
          delete o.uuid;
          return [i.name, { type: i.type, o }];
        }),
      );
    expect(await opts(target)).toEqual(await opts(srcDb));
    const idx = async (db: string) =>
      (await admin.db(db).collection('typed').listIndexes().toArray()).map(({ ns: _ns, ...rest }) => rest).sort((x, y) => String(x.name).localeCompare(String(y.name)));
    expect(await idx(target)).toEqual(await idx(srcDb));
    const one = await admin.db(target).collection('typed').findOne({ code: 'C7' });
    expect(one?.dec).toBeInstanceOf(Decimal128);
    expect(one?.long).toBeInstanceOf(Long);
    expect(one?.ts).toBeInstanceOf(Timestamp);
    expect(one?.bin).toBeInstanceOf(Binary);
    expect(one?.date).toBeInstanceOf(Date);
    const cappedInfo = await admin.db(target).collection('capped').options();
    expect(cappedInfo).toMatchObject({ capped: true, size: 8192, max: 50 });
    await expect(admin.db(target).collection('validated').insertOne({ amount: 'not an int' })).rejects.toThrow();
  });

  it('destination poller: real documents and BSON bytes measured in the destination ($collStats), fraction from bytes', async () => {
    const target = dest[0] as string; // restauré au test précédent
    const sizes = await Promise.all(
      ['typed', 'validated', 'capped'].map(async (c) => {
        const [st] = await admin.db(target).collection(c).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
        return Number((st?.storageStats as { size: number }).size);
      }),
    );
    const total = sizes.reduce((a, b) => a + b, 0) * 2; // total volontairement double : fraction ≈ 0,5
    const tracker = new ProgressTracker({
      bytesTotal: total,
      collections: ['typed', 'validated', 'capped'].map((c) => ({ ns: `${target}.${c}`, docsTotal: null })),
    });
    let samples = 0;
    const poller = startDestinationPoller({
      client: admin,
      db: target,
      collections: [{ name: 'typed' }, { name: 'validated' }, { name: 'capped' }, { name: 'not_created_yet' }],
      tracker,
      onSample: () => samples++,
      intervalMs: 30,
    });
    try {
      await waitFor(() => samples > 0, 10_000);
    } finally {
      await poller.stop();
    }
    const snap = tracker.snapshot();
    expect(snap.docsDone).toBe(60 + 5 + 20);
    expect(snap.bytesDone).toBe(total / 2);
    expect(snap.phaseFraction).toBeCloseTo(0.5);
    expect(snap.collections.find((c) => c.ns === `${target}.typed`)?.status).toBe('running');
  });

  it('restore dry-run: free disk space that cannot be measured is -1 (same convention as migrations), never 0', async () => {
    vi.mocked(shared.freeBytes).mockResolvedValueOnce(null);
    const target = dest[7] as string;
    const dr = await call<{ freeDiskBytes: number }>(
      dryRunRoute.POST(request('POST', '/api/restores/dry-run', { body: { backupId: fullBackup.id, archiveDb: srcDb, destination: { connectionId, db: target } } })),
    );
    expect(dr.status).toBe(200);
    expect(dr.body.data.freeDiskBytes).toBe(-1);
    // Mesure disponible : valeur réelle.
    const measured = await call<{ freeDiskBytes: number }>(
      dryRunRoute.POST(request('POST', '/api/restores/dry-run', { body: { backupId: fullBackup.id, archiveDb: srcDb, destination: { connectionId, db: target } } })),
    );
    expect(measured.body.data.freeDiskBytes).toBeGreaterThan(0);
    expect(await admin.db(target).listCollections().toArray()).toHaveLength(0);
  });

  it('partial backup then restore under a new name', async () => {
    const r = await startBackup({ db: srcDb, collections: ['typed', 'capped'] });
    const op = await settle(r.body.data.opId);
    expect(op.status, JSON.stringify(op.error)).toBe('succeeded');
    partialBackup = backupOfOp(op.id);
    expect(partialBackup.collections).toEqual(['typed', 'capped']);

    const target = dest[1] as string;
    const dr = await dryRun({ backupId: partialBackup.id, archiveDb: srcDb, destination: { connectionId, db: target } });
    expect(dr.body.data.blocking).toBe(false);
    const started = await startRestore({ dryRunId: dr.body.data.id, planHash: dr.body.data.planHash, confirmation: target });
    const rop = await settle(started.body.data.opId);
    expect(rop.status, JSON.stringify(rop.error)).toBe('succeeded');
    const names = (await admin.db(target).listCollections().toArray()).map((c) => c.name).sort();
    expect(names).toEqual(['capped', 'typed']);
    expect(await rawDocs(target, 'typed')).toEqual(await rawDocs(srcDb, 'typed'));
  });

  it('refuses to restore into a non-empty database (dry-run and just before writing)', async () => {
    const busy = dest[2] as string;
    await admin.db(busy).collection('existing').insertOne({ keep: true });
    const dr = await dryRun({ backupId: fullBackup.id, archiveDb: srcDb, destination: { connectionId, db: busy } });
    expect(dr.body.data.blocking).toBe(true);
    expect(dr.body.data.checks.find((c) => c.id === 'destination.empty')?.status).toBe('fail');
    const refused = await startRestore({ dryRunId: dr.body.data.id, planHash: dr.body.data.planHash, confirmation: busy });
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('DRY_RUN_BLOCKING');

    // Destination remplie entre le contrôle à blanc et l'exécution.
    const late = dest[3] as string;
    const dr2 = await dryRun({ backupId: fullBackup.id, archiveDb: srcDb, destination: { connectionId, db: late } });
    expect(dr2.body.data.blocking).toBe(false);
    await admin.db(late).collection('intruder').insertOne({ x: 1 });
    const refused2 = await startRestore({ dryRunId: dr2.body.data.id, planHash: dr2.body.data.planHash, confirmation: late });
    expect(refused2.status).toBe(409);
    expect(refused2.body.error?.code).toBe('DESTINATION_NOT_EMPTY');
    expect((await admin.db(late).listCollections().toArray()).map((c) => c.name)).toEqual(['intruder']);
    expect(await admin.db(busy).collection('existing').countDocuments()).toBe(1);
  });

  it('detects an altered archive and refuses to restore it', async () => {
    const buf = fs.readFileSync(partialBackup.filePath);
    const pos = Math.floor(buf.length / 2);
    buf[pos] = (buf[pos] as number) ^ 0x01;
    fs.writeFileSync(partialBackup.filePath, buf);
    const v = await call<{ status: string; sha256: { match: boolean } }>(
      verifyRoute.POST(request('POST', `/api/backups/${partialBackup.id}/verify`), ctx({ id: partialBackup.id })),
    );
    expect(v.body.data.status).toBe('corrupted');
    expect(v.body.data.sha256.match).toBe(false);
    const target = dest[4] as string;
    const dr = await dryRun({ backupId: partialBackup.id, archiveDb: srcDb, destination: { connectionId, db: target } });
    expect(dr.body.data.blocking).toBe(true);
    expect(dr.body.data.checks.find((c) => c.id === 'backup.integrity')?.status).toBe('fail');
    expect(await admin.db(target).listCollections().toArray()).toHaveLength(0);
  });

  it('cancelling a backup deletes the partial archive and the --config file', async () => {
    const r = await startBackup({ db: bigDb });
    const opId = r.body.data.opId;
    const logs = getRuntime().history().logs;
    await waitFor(() => logs.list(opId).some((l) => l.source === 'mongodump'));
    getRuntime().registry().cancel(opId);
    const op = await settle(opId);
    expect(op.status).toBe('cancelled');
    expect(getRuntime().history().backups.list({ limit: 1000 }).some((b) => b.opId === opId)).toBe(false);
    const dir = path.dirname(fullBackup.filePath);
    expect(fs.readdirSync(dir).some((n) => n.startsWith(opId))).toBe(false);
    expect(opTmpExists(opId)).toBe(false);
    // Étape d'arrêt conservée et état par collection persisté malgré l'annulation.
    const stored = getRuntime().history().operations.get(opId)!;
    expect(stored.phase).toBe('dumping');
    const rows = getRuntime().history().operations.listCollections(opId);
    expect(rows.map((r) => r.sourceNs)).toEqual([`${bigDb}.bulk`]);
    expect(rows[0]?.status).not.toBe('done');
    expect(rows[0]?.docsTotal).toBe(BIG_DOCS);
    expect(stored.docsDone).toBe(rows[0]?.docsDone);
    // Annulation par l'utilisateur : jamais présentée comme un arrêt de l'application.
    const messages = logs.list(opId, { limit: 1000 }).map((l) => l.message);
    expect(messages).toContain('Annulation demandée : arrêt de mongodump.');
    expect(messages.join('\n')).not.toMatch(/Arrêt de l’application/);
  });

  it('application shutdown during a backup: interrupted, logs say "Application shutdown", never "Cancellation requested"', async () => {
    const r = await startBackup({ db: bigDb });
    const opId = r.body.data.opId;
    const logs = getRuntime().history().logs;
    await waitFor(() => logs.list(opId).some((l) => l.source === 'mongodump'));
    getRuntime().registry().interrupt(opId, logs);
    const op = await settle(opId);
    expect(op.status).toBe('interrupted');
    const messages = logs.list(opId, { limit: 1000 }).map((l) => l.message);
    expect(messages).toContain('Arrêt de l’application : arrêt de mongodump.');
    expect(messages.some((m) => m.startsWith('Sauvegarde interrompue : arrêt de l’application'))).toBe(true);
    expect(messages.join('\n')).not.toMatch(/Annulation demandée|Sauvegarde annulée|Restauration annulée/);
    const dir = path.dirname(fullBackup.filePath);
    expect(fs.readdirSync(dir).some((n) => n.startsWith(opId))).toBe(false);
    expect(opTmpExists(opId)).toBe(false);
  });

  it('cancelling a restore: status cancelled, destination partial and NOT deleted', async () => {
    const b = await startBackup({ db: bigDb });
    const bop = await settle(b.body.data.opId);
    expect(bop.status, JSON.stringify(bop.error)).toBe('succeeded');
    bigBackup = backupOfOp(bop.id);

    const target = dest[5] as string;
    const dr = await dryRun({ backupId: bigBackup.id, archiveDb: bigDb, destination: { connectionId, db: target } });
    expect(dr.body.data.blocking).toBe(false);
    const started = await startRestore({ dryRunId: dr.body.data.id, planHash: dr.body.data.planHash, confirmation: target });
    const opId = started.body.data.opId;
    await waitFor(async () => (await admin.db(target).collection('bulk').estimatedDocumentCount()) > 0);
    getRuntime().registry().cancel(opId);
    const op = await settle(opId);
    expect(op.status).toBe('cancelled');
    expect(op.destState).toBe('partial');
    expect(opTmpExists(opId)).toBe(false);
    // Rien n'a été supprimé dans MongoDB.
    expect((await admin.db(target).listCollections().toArray()).map((c) => c.name)).toContain('bulk');
    const count = await admin.db(target).collection('bulk').countDocuments();
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(BIG_DOCS);
    const logs = getRuntime().history().logs.list(opId, { limit: 1000 });
    expect(logs.some((l) => /est peut-être partiellement restaurée/.test(l.message))).toBe(true);
    expect(logs.map((l) => l.message)).toContain('Annulation demandée : arrêt de mongorestore.');
    expect(logs.some((l) => /Arrêt de l’application|arrêt de l’application/.test(l.message))).toBe(false);
    const detail = await restoreDetail(opId);
    expect(detail.body.data.verification?.result).toBe('not_run');
    expect(detail.body.data.verification?.checks[0]?.detail).toMatch(/bulk/);

    // Progression au moment de l'arrêt : compteurs, collections et étape persistés.
    const stored = getRuntime().history().operations.get(opId)!;
    expect(stored.phase).toBe('restoring');
    expect(stored.docsDone).toBeGreaterThan(0);
    expect(stored.docsDone).toBe(count);
    expect(stored.bytesDone).toBeGreaterThan(0);
    const rows = getRuntime().history().operations.listCollections(opId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sourceNs: `${bigDb}.bulk`, targetNs: `${target}.bulk`, docsTotal: BIG_DOCS, docsDone: count });
    expect(rows[0]?.bytes).toBeGreaterThan(0);
    const od = await operationDetail(opId);
    expect(od.status).toBe(200);
    expect(od.body.data.operation.docsDone).toBe(count);
    expect(od.body.data.collections).toHaveLength(1);
    expect(od.body.data.progress).not.toBeNull();
    expect(od.body.data.progress.docsDone).toBe(count);
    // Volume réel mesuré (pas de 0 figé) : fraction tirée des octets écrits dans la destination.
    const last = progressDuring(opId, 'restoring').at(-1)!;
    expect(last.bytesDone).toBeGreaterThan(0);
    expect(last.phaseFraction).toBeGreaterThan(0);
    expect(last.phaseFraction).toBeLessThan(1);
  });

  it('application shutdown during a restore: interrupted, destination kept, report says shutdown (not cancelled)', async () => {
    const target = dest[10] as string;
    const dr = await dryRun({ backupId: bigBackup.id, archiveDb: bigDb, destination: { connectionId, db: target } });
    expect(dr.body.data.blocking).toBe(false);
    const started = await startRestore({ dryRunId: dr.body.data.id, planHash: dr.body.data.planHash, confirmation: target });
    const opId = started.body.data.opId;
    await waitFor(async () => (await admin.db(target).collection('bulk').estimatedDocumentCount()) > 0);
    const logs = getRuntime().history().logs;
    getRuntime().registry().interrupt(opId, logs);
    const op = await settle(opId);
    expect(op.status).toBe('interrupted');
    expect(op.destState).toBe('partial');
    expect((await admin.db(target).listCollections().toArray()).map((c) => c.name)).toContain('bulk');
    const messages = logs.list(opId, { limit: 1000 }).map((l) => l.message);
    expect(messages).toContain('Arrêt de l’application : arrêt de mongorestore.');
    expect(messages.some((m) => m.startsWith('Restauration interrompue : arrêt de l’application.'))).toBe(true);
    expect(messages.join('\n')).not.toMatch(/Annulation demandée|Sauvegarde annulée|Restauration annulée/);
    const detail = await restoreDetail(opId);
    expect(detail.body.data.verification?.checks[0]?.detail).toMatch(/^Restauration interrompue par l’arrêt de l’application \(ce n’est pas une annulation par l’utilisateur\)/);
  });

  it('a failing mongorestore leaves the destination partial, untouched by the app, and removes --config', async () => {
    // Archive importée : doublons + index unique → échec de mongorestore à la création de l'index.
    const gz = buildArchive([
      {
        db: dupDb,
        collection: 'dups',
        indexes: [
          { v: 2, key: { _id: 1 }, name: '_id_' },
          { v: 2, key: { k: 1 }, name: 'k_unique', unique: true },
        ],
        docs: [
          { _id: 1, k: 'same' },
          { _id: 2, k: 'same' },
        ],
      },
    ]);
    const { body, contentType } = multipartBody(gz);
    const imp = await call<{ backup: { id: string; db: string } }>(
      importRoute.POST(request('POST', '/api/backups/import', { raw: body, headers: { 'content-type': contentType, 'idempotency-key': key() } })),
    );
    expect(imp.status).toBe(201);
    expect(imp.body.data.backup.db).toBe(dupDb);

    const target = dest[6] as string;
    const dr = await dryRun({ backupId: imp.body.data.backup.id, archiveDb: dupDb, destination: { connectionId, db: target } });
    expect(dr.body.data.blocking, JSON.stringify(dr.body.data.checks)).toBe(false);
    const started = await startRestore({ dryRunId: dr.body.data.id, planHash: dr.body.data.planHash, confirmation: target });
    const op = await settle(started.body.data.opId);
    expect(op.status).toBe('failed');
    expect(op.error?.code).toBe('RESTORE_FAILED');
    expect(op.destState).toBe('partial');
    expect(opTmpExists(op.id)).toBe(false);
    expect(await admin.db(target).collection('dups').countDocuments()).toBe(2);
  });

  it('archive with system.js and server-side JavaScript: system.* never restored, warnings, plan stale after a profile change (409)', async () => {
    const b = await startBackup({ db: jsDb });
    const bop = await settle(b.body.data.opId);
    expect(bop.status, JSON.stringify(bop.error)).toBe('succeeded');
    const rec = backupOfOp(bop.id);
    const target = dest[8] as string;
    const req0 = { backupId: rec.id, archiveDb: jsDb, destination: { connectionId, db: target } };

    const dr = await dryRun(req0);
    expect(dr.status).toBe(200);
    expect(dr.body.data.blocking, JSON.stringify(dr.body.data.checks)).toBe(false);
    const byId = Object.fromEntries(dr.body.data.checks.map((c) => [c.id, c]));
    expect(byId['archive.namespaces']).toMatchObject({ status: 'warn' });
    expect(byId['archive.namespaces']?.detail).toContain('« system.js »');
    expect(byId['archive.serverJavaScript']).toMatchObject({ status: 'warn' });
    expect(byId['archive.serverJavaScript']?.detail).toContain('$function');
    expect(byId['archive.serverJavaScript']?.detail).toContain('« js_view »');
    expect(dr.body.data.collections.map((c) => c.target).sort()).toEqual([`${target}.items`, `${target}.js_view`]);

    // Profil de destination modifié après le contrôle à blanc (options de connexion) : plan périmé.
    const profile = getRuntime().history().connections.get(connectionId)!;
    const patched = await call(
      connectionIdRoute.PATCH(
        request('PATCH', `/api/connections/${connectionId}`, {
          body: {
            mode: 'fields',
            scheme: 'mongodb',
            hosts: profile.hosts,
            username: USER,
            authSource: 'admin',
            tls: { enabled: false },
            options: { replicaSet: rs.setName, connectTimeoutMS: '9000' },
          },
        }),
        ctx({ id: connectionId }),
      ),
    );
    expect(patched.status).toBe(200);
    const stale = await startRestore({ dryRunId: dr.body.data.id, planHash: dr.body.data.planHash, confirmation: target });
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe('PLAN_STALE');
    expect((await admin.db(target).listCollections().toArray()).length).toBe(0);

    // Nouveau contrôle à blanc : restauration sans system.js.
    const dr2 = await dryRun(req0);
    expect(dr2.body.data.planHash).not.toBe(dr.body.data.planHash);
    const started = await startRestore({ dryRunId: dr2.body.data.id, planHash: dr2.body.data.planHash, confirmation: target });
    expect(started.status).toBe(202);
    const rop = await settle(started.body.data.opId);
    expect(rop.status, JSON.stringify(rop.error)).toBe('succeeded');
    // `system.views` : créée par MongoDB lui-même pour la vue ; `system.js` : jamais restaurée.
    const names = (await admin.db(target).listCollections().toArray()).map((c) => c.name).sort();
    expect(names.filter((n) => n !== 'system.views')).toEqual(['items', 'js_view']);
    expect(names).not.toContain('system.js');
    expect(await admin.db(target).collection('system.js').countDocuments()).toBe(0);

    // Contrôle à blanc trop ancien : refusé (24 h, comme la migration).
    const dr3 = await dryRun({ ...req0, destination: { connectionId, db: dest[9] as string } });
    const reports = getRuntime().history().reports;
    const stored = reports.getParsed<Record<string, unknown>>(dr3.body.data.id)!;
    const old = { ...stored.report, createdAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString() };
    getRuntime().history().db.prepare('UPDATE reports SET json = ? WHERE id = ?').run(JSON.stringify(old), dr3.body.data.id);
    const expired = await startRestore({ dryRunId: dr3.body.data.id, planHash: dr3.body.data.planHash, confirmation: dest[9] as string });
    expect(expired.status).toBe(409);
    expect(expired.body.error?.code).toBe('DRY_RUN_EXPIRED');
  });

  it('the password never appears in logs, SQLite, responses or console output', async () => {
    const history = getRuntime().history();
    const allLogs = history.db.prepare('SELECT message FROM operation_logs').all() as { message: string }[];
    expect(allLogs.length).toBeGreaterThan(10);
    history.db.exec('PRAGMA wal_checkpoint(FULL)');
    const { historyDb } = getDataPaths();
    const files = [historyDb, `${historyDb}-wal`, `${historyDb}-shm`].filter((f) => fs.existsSync(f));
    const haystacks = [
      ...allLogs.map((l) => l.message),
      ...files.map((f) => fs.readFileSync(f).toString('latin1')),
      ...files.map((f) => fs.readFileSync(f).toString('utf8')),
      ...responses,
      ...consoleLines,
    ];
    for (const text of haystacks) {
      for (const v of secretVariants(PWD)) expect(text.includes(v), `password variant found: ${v}`).toBe(false);
    }
    expect(fs.readdirSync(getDataPaths().tmpDir)).toEqual([]);
  });
});
