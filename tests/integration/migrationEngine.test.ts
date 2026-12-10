import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Binary,
  BSONRegExp,
  Decimal128,
  Double,
  Int32,
  Long,
  MaxKey,
  MinKey,
  MongoClient,
  ObjectId,
  Timestamp,
  UUID,
  type CommandStartedEvent,
  type Document,
} from 'mongodb';
import { afterAll, beforeAll, expect, it } from 'vitest';
import * as dryRunRoute from '@/app/api/migrations/dry-run/route';
import * as migrationsRoute from '@/app/api/migrations/route';
import { createConnection } from '@/app/api/connections/_lib/service';
import { getDataPaths } from '@/server/config/paths';
import { DEFAULT_POOL_LIMITS, MongoClientPool, resetClientPoolForTests } from '@/server/engines/mongodb/clientPool';
import { getListenPort } from '@/server/http/localOrigin';
import type { ExecutorHooks } from '@/server/migration/executor';
import type { MigrationDryRun } from '@/server/migration/planner';
import { serverLockKey as backupServerLockKey } from '@/server/backup/shared';
import { withConnectionSession } from '@/server/engines/registry';
import { serverLockKey, startMigration } from '@/server/migration/service';
import { lockKey } from '@/server/operations/registry';
import { getRuntime, resetRuntimeForTests } from '@/server/runtime';
import { secretVariants } from '@/server/security/redact';
import type { Operation, OperationEventInput, ProgressState, VerificationReport } from '@/server/types';
import { operationDetail } from '@/app/api/operations/_lib/service';
import { randomTestDbName, dropTestDb } from '../helpers/randomDb';
import { createTestUser, startReplSet, type TestReplSet } from '../helpers/replsets';
import { oplogEntriesFor, oplogNow, takeSnapshot, watchDatabase, type SourceSnapshot, type TestWatch } from '../helpers/sourceSnapshot';
import { describeWithTools } from '../helpers/toolsAvailable';
import { sessionCookie } from '../helpers/session';

/**
 * Moteur de migration de bout en bout : deux replica sets distincts (mongodb-memory-server),
 * vrais mongodump / mongorestore, bases `dbx_test_<aléatoire>` uniquement.
 * Preuves d'immuabilité de la source indépendantes de l'application (sourceSnapshot.ts) :
 * empreinte S0 = S1, zéro événement de change stream, zéro entrée d'oplog, et surveillance
 * des commandes du pilote de l'application (aucune commande d'écriture).
 */

const PWD = `p@ss:w/rd%#?&"'\\ é`;
const BIG_DOCS = 400_000;

const SRC = randomTestDbName(); // source riche (cluster A)
const BIG = randomTestDbName(); // source volumineuse (annulations)
const WSRC = randomTestDbName(); // source modifiée pendant la migration (test dédié)
const USRC = randomTestDbName(); // source dont un document est MODIFIÉ (sans changer les comptes)
const D = {
  full: randomTestDbName(),
  same: randomTestDbName(), // cluster A
  notEmpty: randomTestDbName(),
  rwOnly: randomTestDbName(),
  cancelRestore: randomTestDbName(),
  cancelDump: randomTestDbName(),
  fail: randomTestDbName(),
  writes: randomTestDbName(),
  stale: randomTestDbName(),
  locked: randomTestDbName(),
  deep: randomTestDbName(),
  hash: randomTestDbName(),
  altered: randomTestDbName(),
  updated: randomTestDbName(),
  raced: randomTestDbName(),
  shutdown: randomTestDbName(),
  hashSrc: randomTestDbName(),
};

let rsA: TestReplSet;
let rsB: TestReplSet;
const conn: Record<string, string> = {};

/* Preuves collectées */
const responses: string[] = [];
const toolArgs: { tool: string; args: readonly string[]; ps: string }[] = [];
const events: { opId: string; body: OperationEventInput }[] = [];
const appCommands: { port: number; db: string; name: string; write: boolean; maxTimeMS?: unknown }[] = [];
let srcSnapshot: SourceSnapshot;
let bigSnapshot: SourceSnapshot;
let srcWatch: TestWatch;
let bigWatch: TestWatch;
let oplogStart: Timestamp;

const WRITE_COMMANDS = new Set([
  'insert',
  'update',
  'delete',
  'findAndModify',
  'create',
  'createIndexes',
  'drop',
  'dropDatabase',
  'dropIndexes',
  'collMod',
  'renameCollection',
  'bulkWrite',
  'applyOps',
  'convertToCapped',
  'cloneCollectionAsCapped',
  'createUser',
  'updateUser',
  'dropUser',
  'grantRolesToUser',
  'revokeRolesFromUser',
]);

/* ------------------------------------------------------------------ */
/* Outils de test                                                      */

const HOST = () => `127.0.0.1:${getListenPort()}`;

function request(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://${HOST()}${url}`, {
    method: 'POST',
    headers: { host: HOST(), cookie: sessionCookie(), 'x-dbx-token': getRuntime().csrfToken, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
}

async function read<T>(res: Response): Promise<{ status: number; json: Envelope<T> }> {
  const text = await res.text();
  responses.push(text);
  return { status: res.status, json: JSON.parse(text) as Envelope<T> };
}

async function dryRun(plan: unknown): Promise<{ status: number; json: Envelope<MigrationDryRun> }> {
  return read<MigrationDryRun>(await dryRunRoute.POST(request('/api/migrations/dry-run', plan)));
}

type StartData = { opId: string; created: boolean; operation: Operation };
async function start(body: unknown, key: string | null): Promise<{ status: number; json: Envelope<StartData> }> {
  return read<StartData>(await migrationsRoute.POST(request('/api/migrations', body, key ? { 'idempotency-key': key } : {})));
}

function key(label: string): string {
  return `key-${label}-${Math.random().toString(36).slice(2, 12)}`;
}

function plan(srcConn: string, srcDb: string, dstConn: string, dstDb: string, extra: Record<string, unknown> = {}) {
  return { source: { connectionId: srcConn, db: srcDb }, destination: { connectionId: dstConn, db: dstDb }, ...extra };
}

async function settle(opId: string): Promise<Operation> {
  const p = getRuntime().registry().whenSettled(opId);
  if (!p) throw new Error('operation inconnue');
  return p;
}

/** Événements `progress` publiés pendant une étape (entre son événement `phase` et le suivant). */
function progressDuring(opId: string, phase: string): ProgressState[] {
  const out: ProgressState[] = [];
  let inside = false;
  for (const e of events) {
    if (e.opId !== opId) continue;
    if (e.body.type === 'phase') inside = e.body.phase === phase;
    else if (inside && e.body.type === 'progress') out.push(e.body.progress);
  }
  return out;
}

function verificationReport(opId: string): VerificationReport {
  const list = getRuntime().history().reports.listByOperation(opId).filter((r) => r.kind === 'verification');
  expect(list.length).toBe(1);
  return JSON.parse(list[0]!.json) as VerificationReport;
}

function check(report: { checks: { id: string; status: string; detail: string }[] }, id: string) {
  const c = report.checks.find((x) => x.id === id);
  expect(c, `contrôle ${id}`).toBeDefined();
  return c!;
}

function psArgs(pid: number): Promise<string> {
  return new Promise((resolve) => execFile('ps', ['-ww', '-o', 'args=', '-p', String(pid)], (err, out) => resolve(err ? '' : out)));
}

function hooks(extra: ExecutorHooks = {}): ExecutorHooks {
  return {
    ...extra,
    onToolStart(tool, args, pid) {
      const entry = { tool, args: [...args], ps: '' };
      toolArgs.push(entry);
      void psArgs(pid).then((ps) => (entry.ps = ps));
      extra.onToolStart?.(tool, args, pid);
    },
  };
}

function configFilesOf(opId: string): string[] {
  const files = toolArgs.flatMap((t) => t.args.filter((a) => a.startsWith('--config=')).map((a) => a.slice('--config='.length)));
  return files.filter((f) => f.includes(`${path.sep}${opId}${path.sep}`));
}

function expectNoTmp(opId: string): void {
  expect(fs.existsSync(path.join(getDataPaths().tmpDir, opId))).toBe(false);
}

function expectNoSecret(text: string, label: string): void {
  for (const v of secretVariants(PWD)) expect(text.includes(v), `${label} : variante « ${v} »`).toBe(false);
}

/** Documents bruts (BSON) triés : égalité stricte des types et de l'ordre des champs. */
async function rawDocs(client: MongoClient, db: string, coll: string): Promise<string[]> {
  const docs = (await client.db(db).collection(coll).find({}, { raw: true }).toArray()) as unknown as Buffer[];
  return docs.map((b) => Buffer.from(b).toString('hex')).sort();
}

/* ------------------------------------------------------------------ */

describeWithTools('moteur de migration (deux clusters, outils réels)', () => {
  beforeAll(async () => {
    [rsA, rsB] = await Promise.all([startReplSet({ auth: true }), startReplSet({ auth: true })]);
    const a = await rsA.admin();
    const b = await rsB.admin();

    // Utilisateurs : source en lecture seule, destinations en readWrite + dbAdmin.
    await createTestUser(rsA, { username: 'dbx_reader', password: PWD, roles: [SRC, BIG, WSRC, USRC].map((db) => ({ role: 'read', db })) });
    await createTestUser(rsA, {
      username: 'dbx_writer_a',
      password: PWD,
      roles: [
        { role: 'readWrite', db: D.same },
        { role: 'dbAdmin', db: D.same },
      ],
    });
    const bDbs = [
      D.full, D.notEmpty, D.cancelRestore, D.cancelDump, D.writes, D.stale, D.locked, D.deep, D.hash, D.altered,
      D.updated, D.raced, D.shutdown, D.hashSrc,
    ];
    await createTestUser(rsB, {
      username: 'dbx_writer_b',
      password: PWD,
      roles: bDbs.flatMap((db) => [
        { role: 'readWrite', db },
        { role: 'dbAdmin', db },
      ]),
    });
    await createTestUser(rsB, {
      username: 'dbx_failer',
      password: PWD,
      roles: [
        { role: 'readWrite', db: D.fail },
        { role: 'dbAdmin', db: D.fail },
      ],
    });
    await createTestUser(rsB, { username: 'dbx_rw_only', password: PWD, roles: [{ role: 'readWrite', db: D.rwOnly }] });

    // Source riche : types BSON variés, index, validateur, collection plafonnée, vue.
    const s = a.db(SRC);
    await s.collection('types').insertMany([
      {
        _id: new ObjectId(),
        oid: new ObjectId(),
        dec: Decimal128.fromString('1234567890.123456789012345678901234'),
        date: new Date('2024-02-29T12:34:56.789Z'),
        bin: new Binary(Buffer.from([0, 1, 2, 254, 255]), 0),
        uuid: new UUID(),
        long: Long.fromString('9007199254740993'),
        ts: new Timestamp({ t: 1_700_000_000, i: 7 }),
        int: new Int32(42),
        dbl: new Double(3),
        nested: { a: { b: [1, 'x', { c: null, d: [new Int32(1), new Double(1)] }] } },
        regex: new BSONRegExp('^a.*z$', 'i'),
        min: new MinKey(),
        max: new MaxKey(),
      },
      { _id: 'string-id' as never, v: 1 },
      { _id: 42 as never, v: 2 },
      { _id: { composite: 1, part: 'a' } as never, v: 3 },
      { _id: new UUID() as never, v: 4 },
      { _id: Long.fromNumber(5) as never, v: 5 },
    ]);
    const now = Date.now();
    await s.collection('clients').insertMany(
      Array.from({ length: 60 }, (_, i) => ({
        email: `c${i}@example.test`,
        score: i % 11,
        createdAt: new Date(now - i * 1000),
        tags: ['a', `t${i % 3}`],
      })),
    );
    await s.collection('clients').createIndex({ email: 1 }, { unique: true, name: 'email_unique' });
    await s.collection('clients').createIndex({ score: 1, createdAt: -1 }, { name: 'score_created' });
    await s.collection('clients').createIndex({ createdAt: 1 }, { expireAfterSeconds: 315_360_000, name: 'ttl_created' });
    await s.collection('clients').createIndex({ tags: 1 }, { partialFilterExpression: { score: { $gt: 5 } }, name: 'tags_partial' });
    await s.createCollection('orders', {
      validator: { $jsonSchema: { bsonType: 'object', required: ['amount'], properties: { amount: { bsonType: 'int' } } } },
      validationLevel: 'strict',
      validationAction: 'error',
    });
    await s.collection('orders').insertMany([1, 2, 3, 4].map((n) => ({ amount: new Int32(n * 10) })));
    // Document hors validateur (fidélité de --bypassDocumentValidation).
    await s.collection('orders').insertOne({ amount: 'not-an-int' }, { bypassDocumentValidation: true });
    await s.createCollection('journal', { capped: true, size: 8192, max: 100 });
    await s.collection('journal').insertMany(Array.from({ length: 10 }, (_, i) => ({ i, msg: `line ${i}` })));
    await s.createCollection('clients_view', { viewOn: 'clients', pipeline: [{ $project: { email: 1 } }] });

    // Source volumineuse (annulations).
    const big = a.db(BIG).collection('bulk');
    for (let i = 0; i < BIG_DOCS / 50_000; i++) {
      await big.insertMany(
        Array.from({ length: 50_000 }, (_, k) => ({ i: i * 50_000 + k, s: `${i}-${k}-`.padEnd(200, 'x') })),
        { ordered: false },
      );
    }
    await big.createIndex({ i: 1 }, { name: 'i_1' });
    // Vue : créée par mongorestore en toute fin de restauration (jamais « done » si l'opération s'arrête avant).
    await a.db(BIG).createCollection('bulk_view', { viewOn: 'bulk', pipeline: [{ $project: { i: 1 } }] });
    await a.db(WSRC).collection('events').insertMany(Array.from({ length: 10 }, (_, i) => ({ i })));
    await a.db(USRC).collection('events').insertMany(Array.from({ length: 10 }, (_, i) => ({ i, state: 'new' })));

    // Collection préexistante : destination non vide.
    await b.db(D.notEmpty).collection('existing').insertOne({ keep: true });

    // Preuves indépendantes de l'application : instantanés, flux, oplog.
    srcSnapshot = await takeSnapshot(a, SRC);
    bigSnapshot = await takeSnapshot(a, BIG);
    srcWatch = await watchDatabase(a, SRC);
    bigWatch = await watchDatabase(a, BIG);
    oplogStart = await oplogNow(a);

    // Pool du pilote de l'application avec surveillance des commandes.
    await resetClientPoolForTests();
    const g = globalThis as unknown as Record<symbol, MongoClientPool | undefined>;
    g[Symbol.for('databridge.mongoPool')] = new MongoClientPool(DEFAULT_POOL_LIMITS, (config) => {
      const client = new MongoClient(config.uri, { ...config.options, monitorCommands: true });
      client.on('commandStarted', (e: CommandStartedEvent) => {
        const port = Number(/:(\d+)$/.exec(e.address)?.[1] ?? 0);
        const pipeline = JSON.stringify((e.command as Document).pipeline ?? []);
        const write = WRITE_COMMANDS.has(e.commandName) || (e.commandName === 'aggregate' && /\$out|\$merge/.test(pipeline));
        appCommands.push({ port, db: e.databaseName, name: e.commandName, write, maxTimeMS: (e.command as Document).maxTimeMS });
      });
      return client;
    });

    // Événements publiés sur le bus.
    const bus = getRuntime().bus;
    const publish = bus.publish.bind(bus);
    bus.publish = (opId: string, body: OperationEventInput) => {
      events.push({ opId, body });
      return publish(opId, body);
    };

    // Connexions enregistrées (mot de passe en mémoire de session).
    const profile = async (name: string, rs: TestReplSet, host: string, username: string) =>
      (
        await createConnection({
          mode: 'fields',
          name,
          scheme: 'mongodb',
          hosts: [`${host}:${rs.port}`],
          username,
          authSource: 'admin',
          tls: { enabled: false },
          options: { replicaSet: rs.setName },
          password: PWD,
          secretStorage: 'session',
        })
      ).id;
    conn.srcA = await profile('A reader', rsA, '127.0.0.1', 'dbx_reader');
    conn.srcAlocal = await profile('A reader via localhost', rsA, 'localhost', 'dbx_reader');
    conn.dstA = await profile('A writer', rsA, '127.0.0.1', 'dbx_writer_a');
    conn.dstB = await profile('B writer', rsB, '127.0.0.1', 'dbx_writer_b');
    conn.failB = await profile('B failer', rsB, '127.0.0.1', 'dbx_failer');
    conn.rwOnlyB = await profile('B readWrite only', rsB, '127.0.0.1', 'dbx_rw_only');
  }, 240_000);

  afterAll(async () => {
    await srcWatch?.close().catch(() => {});
    await bigWatch?.close().catch(() => {});
    await resetClientPoolForTests();
    resetRuntimeForTests();
    const a = rsA ? await rsA.admin() : null;
    const b = rsB ? await rsB.admin() : null;
    for (const db of [SRC, BIG, WSRC, USRC, D.same]) if (a) await dropTestDb(a, db).catch(() => {});
    for (const db of Object.values(D)) if (b) await dropTestDb(b, db).catch(() => {});
    await Promise.all([rsA?.stop(), rsB?.stop()]);
  }, 60_000);

  /* ---------------------------------------------------------------- */

  it('dry-run : rapport complet, non bloquant, enregistré, sans écriture', async () => {
    const r = await dryRun(plan(conn.srcA!, SRC, conn.dstB!, D.full));
    expect(r.status).toBe(200);
    const report = r.json.data!;
    expect(report.blocking).toBe(false);
    expect(report.planHash).toMatch(/^[a-f0-9]{64}$/);
    for (const id of [
      'plan.distinct',
      'plan.names',
      'tools.available',
      'source.connection',
      'destination.connection',
      'plan.samePhysical',
      'version.compatibility',
      'source.database',
      'source.collections',
      'source.privileges',
      'source.readOnlyAccount',
      'destination.privileges',
      'destination.empty',
      'destination.namespaces',
      'source.indexes',
      'source.views',
      'size.estimate',
      'disk.space',
    ]) {
      expect(['pass', 'warn', 'skipped']).toContain(check(report, id).status);
    }
    expect(check(report, 'source.readOnlyAccount').status).toBe('pass');
    expect(check(report, 'destination.privileges').status).toBe('pass');
    expect(report.collections.map((c) => c.target).sort()).toEqual(
      ['clients', 'clients_view', 'journal', 'orders', 'types'].map((n) => `${D.full}.${n}`),
    );
    expect(report.sourceVersion).toMatch(/^\d+\.\d+/);
    expect(report.toolsVersion).toMatch(/^100\./);
    expect(report.freeDiskBytes).toBeGreaterThan(0);
    // Même plan : même empreinte.
    const again = await dryRun(plan(conn.srcA!, SRC, conn.dstB!, D.full));
    expect(again.json.data?.planHash).toBe(report.planHash);
    expect(getRuntime().history().reports.get(report.id)?.kind).toBe('dryrun');
    // La destination n'existe toujours pas.
    const names = await (await rsB.admin()).db(D.full).listCollections().toArray();
    expect(names).toEqual([]);
  });

  it(
    'migration complète entre deux clusters par l’API : double soumission → un seul opId, copie fidèle, source intacte',
    async () => {
      const dr = (await dryRun(plan(conn.srcA!, SRC, conn.dstB!, D.full))).json.data!;
      const k = key('full');
      const body = { dryRunId: dr.id, planHash: dr.planHash, confirmation: D.full };
      const commandsBefore = appCommands.length;
      const [first, second] = await Promise.all([start(body, k), start(body, k)]);
      expect(first.json.ok && second.json.ok).toBe(true);
      expect(second.json.data?.opId).toBe(first.json.data?.opId);
      expect([first.status, second.status].sort()).toEqual([200, 202]);
      const opId = first.json.data!.opId;
      const third = await start(body, k);
      expect(third.json.data?.opId).toBe(opId);
      expect(third.status).toBe(200);

      const op = await settle(opId);
      expect(op.status, JSON.stringify(op.error)).toBe('succeeded');
      expect(op.destState).toBe('complete');
      expect(getRuntime().history().operations.list({ type: 'migration' }).filter((o) => o.idempotencyKey === k)).toHaveLength(1);

      const report = verificationReport(opId);
      expect(report.result).toBe('passed');
      expect(report.sourceUnchanged).toBe('yes');
      for (const id of ['verify.collections', 'verify.options', 'verify.validators', 'verify.indexes', 'verify.counts']) {
        expect(check(report, id).status).toBe('pass');
      }
      expect(check(report, 'verify.counts').detail).toMatch(/Des nombres égaux ne prouvent pas un contenu identique/);
      expect(check(report, 'verify.hash').status).toBe('skipped');
      expect(check(report, 'source.unchanged').status).toBe('pass');
      // CYB-003 : par défaut, AUCUN dbHash sur la source (verrou sur la base) ; le rapport le dit.
      expect(check(report, 'source.unchanged').detail).toMatch(/dbHash non exécuté sur la source/);
      expect(appCommands.slice(commandsBefore).filter((c) => c.name === 'dbHash' && c.port === rsA.port)).toEqual([]);

      // Volume transféré enregistré (tableau de bord) : documents et octets réels.
      const stored = getRuntime().history().operations.get(opId)!;
      expect(stored.docsDone).toBe(6 + 60 + 5 + 10);
      expect(stored.bytesDone).toBeGreaterThan(0);
      // Restore : fraction et volume réels ; jamais une fraction 0 présentée comme une mesure.
      const during = progressDuring(opId, 'restore');
      expect(during[0]?.phaseFraction).toBeNull();
      const lastRestore = during.at(-1)!;
      expect(lastRestore.bytesTotal).toBeGreaterThan(0);
      expect(lastRestore.bytesDone).toBe(lastRestore.bytesTotal);
      expect(lastRestore.phaseFraction).toBe(1);
      expect(stored.phase).toBe('verify');

      // Fidélité vérifiée par le test lui-même (indépendamment de l'application).
      const a = await rsA.admin();
      const b = await rsB.admin();
      for (const coll of ['types', 'clients', 'orders', 'journal']) {
        expect(await rawDocs(b, D.full, coll), coll).toEqual(await rawDocs(a, SRC, coll));
      }
      const dst = await takeSnapshot(b, D.full);
      expect(Object.keys(dst.collections).sort()).toEqual(Object.keys(srcSnapshot.collections).sort());
      for (const [name, c] of Object.entries(srcSnapshot.collections)) expect(dst.collections[name], name).toEqual(c);
      for (const coll of ['types', 'clients', 'orders']) expect(dst.dbHash[coll], coll).toBe(srcSnapshot.dbHash[coll]);
      const bad = await b.db(D.full).collection('orders').findOne({ amount: 'not-an-int' });
      expect(bad).not.toBeNull();

      // Sauvegarde : archive 0600, SHA-256 exact, origine migration.
      const backups = getRuntime().history().backups.list({ origin: 'migration' }).filter((x) => x.opId === opId);
      expect(backups).toHaveLength(1);
      const rec = backups[0]!;
      expect(rec.filePath).toBe(path.join(getDataPaths().backupsDir, `${opId}.archive.gz`));
      expect(fs.existsSync(`${rec.filePath}.partial`)).toBe(false);
      expect(fs.statSync(rec.filePath).mode & 0o777).toBe(0o600);
      expect(createHash('sha256').update(fs.readFileSync(rec.filePath)).digest('hex')).toBe(rec.sha256);
      expect(rec.collections).toBe('all');

      // Étapes publiées dans l'ordre, fichiers temporaires supprimés.
      const phases = events.filter((e) => e.opId === opId && e.body.type === 'phase').map((e) => (e.body as { phase: string }).phase);
      expect(phases).toEqual(['preflight', 'fingerprint', 'dump', 'checksum', 'restore', 'verify']);
      expectNoTmp(opId);
      expect(fs.readdirSync(getDataPaths().tmpDir).filter((f) => f === opId)).toEqual([]);
    },
    120_000,
  );

  it(
    'vérification de contenu réellement exécutée : verify=deep et verify=hash → pass (moteur de comparaison)',
    async () => {
      for (const [level, dst] of [
        ['deep', D.deep],
        ['hash', D.hash],
      ] as const) {
        const dr = (await dryRun(plan(conn.srcA!, SRC, conn.dstB!, dst, { verify: level }))).json.data!;
        expect(dr.blocking).toBe(false);
        const before = appCommands.length;
        const res = await startMigration({ dryRunId: dr.id, planHash: dr.planHash, confirmation: dst }, key(level), { hooks: hooks() });
        const op = await settle(res.opId);
        expect(op.status, JSON.stringify(op.error)).toBe('succeeded');
        const report = verificationReport(res.opId);
        expect(report.result).toBe('passed');
        expect(check(report, `verify.${level}`).status).toBe('pass');
        expect(check(report, `verify.${level}`).detail).toMatch(/est identique à la source/);
        // Ce qui a été vérifié et par quel moyen : deep sans dbHash (aucun verrou), hash = dbHash
        // des deux côtés, toujours borné par maxTimeMS.
        const srcHashes = appCommands.slice(before).filter((c) => c.name === 'dbHash' && c.port === rsA.port && c.db === SRC);
        if (level === 'deep') {
          expect(srcHashes).toEqual([]);
          expect(check(report, 'verify.deep').detail).toMatch(/sans dbHash/);
        } else {
          expect(srcHashes.length).toBe(1);
          expect(srcHashes.every((c) => typeof c.maxTimeMS === 'number' && c.maxTimeMS > 0)).toBe(true);
          expect(check(report, 'verify.hash').detail).toMatch(/dbHash des deux côtés/);
        }
        expect(report.deep?.level).toBe(level);
        expect(report.deep?.identical).toBe(true);
      }
    },
    120_000,
  );

  it(
    'verify=deep : destination altérée après la restauration (injection de test) → verify.deep fail, VERIFICATION_FAILED',
    async () => {
      const dr = (await dryRun(plan(conn.srcA!, SRC, conn.dstB!, D.altered, { verify: 'deep' }))).json.data!;
      const b = await rsB.admin();
      const res = await startMigration({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.altered }, key('altered'), {
        hooks: hooks({
          onPhase: async (phase) => {
            // Après mongorestore, avant la vérification : le TEST modifie un document de la
            // destination (même nombre de documents : seule la comparaison de contenu le voit).
            if (phase === 'verify') await b.db(D.altered).collection('clients').updateOne({ score: 3 }, { $set: { score: 4 } });
          },
        }),
      });
      const op = await settle(res.opId);
      expect(op.status).toBe('failed');
      expect(op.error?.code).toBe('VERIFICATION_FAILED');
      const report = verificationReport(res.opId);
      expect(check(report, 'verify.counts').status).toBe('pass');
      expect(check(report, 'verify.deep').status).toBe('fail');
      expect(check(report, 'verify.deep').detail).toMatch(/« clients »/);
      const clients = report.deep?.collections.find((c) => c.name === 'clients');
      expect(clients?.different).toBe(1);
    },
    120_000,
  );

  it(
    'même cluster avec renommage et sélection partielle : arguments sûrs (jamais --drop), aucun secret, --config supprimé',
    async () => {
      const dr = (await dryRun(plan(conn.srcA!, SRC, conn.dstA!, D.same, { source: { connectionId: conn.srcA, db: SRC, collections: ['types', 'clients'] } })))
        .json.data!;
      expect(dr.blocking).toBe(false);
      expect(check(dr, 'plan.samePhysical').detail).toMatch(/Même serveur, noms de base différents/);
      const res = await startMigration({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.same }, key('same'), { hooks: hooks() });
      const op = await settle(res.opId);
      expect(op.status, JSON.stringify(op.error)).toBe('succeeded');
      const a = await rsA.admin();
      const names = (await a.db(D.same).listCollections().toArray()).map((c) => c.name).sort();
      expect(names).toEqual(['clients', 'types']);
      for (const coll of names) expect(await rawDocs(a, D.same, coll)).toEqual(await rawDocs(a, SRC, coll));
      expect(verificationReport(res.opId).result).toBe('passed');

      const mine = toolArgs.filter((t) => t.args.some((x) => x.includes(`${path.sep}${res.opId}${path.sep}`)));
      expect(mine.map((t) => t.tool)).toEqual(['mongodump', 'mongorestore']);
      const restore = mine[1]!.args;
      expect(restore).toContain(`--nsFrom=${SRC}.*`);
      expect(restore).toContain(`--nsTo=${D.same}.*`);
      expect(restore).toContain(`--nsInclude=${SRC}.clients`);
      expect(restore).toContain('--bypassDocumentValidation');
      for (const t of mine) {
        for (const arg of t.args) {
          expect(/^--(drop|preserveUUID|uri|password|username|host|oplogReplay|noIndexRestore)\b/i.test(arg)).toBe(false);
          expect(arg).not.toMatch(/mongodb:\/\//);
        }
        expectNoSecret(t.args.join(' '), 'arguments');
        expectNoSecret(t.ps, 'ps');
      }
      const configs = configFilesOf(res.opId);
      expect(configs).toHaveLength(2);
      for (const f of configs) expect(fs.existsSync(f)).toBe(false);
      expectNoTmp(res.opId);
    },
    120_000,
  );

  it('refus : destination non vide, source = destination, localhost contre 127.0.0.1, droits readWrite seuls', async () => {
    const notEmpty = (await dryRun(plan(conn.srcA!, SRC, conn.dstB!, D.notEmpty))).json.data!;
    expect(notEmpty.blocking).toBe(true);
    expect(check(notEmpty, 'destination.empty').status).toBe('fail');
    expect(check(notEmpty, 'destination.empty').detail).toMatch(/« existing »/);
    const refused = await start({ dryRunId: notEmpty.id, planHash: notEmpty.planHash, confirmation: D.notEmpty }, key('ne'));
    expect(refused.status).toBe(409);
    expect(refused.json.error?.code).toBe('DRY_RUN_BLOCKING');
    expect(await (await rsB.admin()).db(D.notEmpty).collection('existing').countDocuments()).toBe(1);

    const same = await dryRun(plan(conn.srcA!, SRC, conn.srcA!, SRC));
    expect(same.status).toBe(422);

    const viaLocalhost = (await dryRun(plan(conn.srcA!, SRC, conn.srcAlocal!, SRC))).json.data!;
    expect(viaLocalhost.blocking).toBe(true);
    expect(check(viaLocalhost, 'plan.distinct').status).toBe('pass');
    expect(check(viaLocalhost, 'plan.samePhysical').status).toBe('fail');

    const rwOnly = (await dryRun(plan(conn.srcA!, SRC, conn.rwOnlyB!, D.rwOnly))).json.data!;
    expect(rwOnly.blocking).toBe(true);
    const priv = check(rwOnly, 'destination.privileges');
    expect(priv.status).toBe('fail');
    expect(priv.detail).toMatch(/bypassDocumentValidation/);
    expect(priv.detail).toMatch(/dbAdmin/);
  });

  it('refus : confirmation erronée, planHash faux ou périmé, Idempotency-Key absente', async () => {
    const dr = (await dryRun(plan(conn.srcA!, SRC, conn.dstB!, D.stale))).json.data!;
    expect(dr.blocking).toBe(false);
    const noKey = await start({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.stale }, null);
    expect(noKey.status).toBe(428);
    const wrong = await start({ dryRunId: dr.id, planHash: dr.planHash, confirmation: `${D.stale}x` }, key('conf'));
    expect(wrong.status).toBe(422);
    expect(wrong.json.error?.code).toBe('CONFIRMATION_MISMATCH');
    const caseOnly = await start({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.stale.toUpperCase() }, key('conf'));
    expect(caseOnly.json.error?.code).toBe('CONFIRMATION_MISMATCH');
    const badHash = await start({ dryRunId: dr.id, planHash: 'f'.repeat(64), confirmation: D.stale }, key('hash'));
    expect(badHash.status).toBe(409);
    expect(badHash.json.error?.code).toBe('PLAN_HASH_MISMATCH');
    const missing = await start({ dryRunId: 'no-such-dry-run', planHash: dr.planHash, confirmation: D.stale }, key('nf'));
    expect(missing.status).toBe(404);

    // Profil de destination modifié depuis le contrôle à blanc : plan périmé.
    const repo = getRuntime().history().connections;
    const before = repo.get(conn.dstB!)!;
    repo.update(conn.dstB!, { options: { ...before.options, appName: 'changed' } });
    try {
      const stale = await start({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.stale }, key('stale'));
      expect(stale.status).toBe(409);
      expect(stale.json.error?.code).toBe('PLAN_STALE');
    } finally {
      repo.update(conn.dstB!, { options: before.options });
    }
    expect(await (await rsB.admin()).db(D.stale).listCollections().toArray()).toEqual([]);
  });

  it('verrous : une restauration en cours vers une base bloque une migration vers cette même base', async () => {
    expect(serverLockKey).toBe(backupServerLockKey);
    const dr = (await dryRun(plan(conn.srcA!, SRC, conn.dstB!, D.locked))).json.data!;
    expect(dr.blocking).toBe(false);
    // Verrou pris exactement comme restoreService (lockKey(serverLockKey(identité destination), base)).
    const identity = await withConnectionSession(conn.dstB!, (s) => s.identity());
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const restore = getRuntime().registry().submit({
      type: 'restore',
      idempotencyKey: key('restore-lock'),
      locks: [{ key: lockKey(backupServerLockKey(identity), D.locked), mode: 'exclusive' }],
      destRef: { connectionId: conn.dstB!, db: D.locked },
      run: () => held,
    });
    try {
      const refused = await start({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.locked }, key('locked'));
      expect(refused.status).toBe(409);
      expect(refused.json.error?.code).toBe('RESOURCE_LOCKED');
    } finally {
      release();
      await settle(restore.opId);
    }
    expect(await (await rsB.admin()).db(D.locked).listCollections().toArray()).toEqual([]);
  });

  it(
    'écriture concurrente sur la source pendant la migration : SOURCE_WRITES_DETECTED, rien de masqué',
    async () => {
      const dr = (await dryRun(plan(conn.srcA!, WSRC, conn.dstB!, D.writes))).json.data!;
      const a = await rsA.admin();
      const res = await startMigration({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.writes }, key('w'), {
        hooks: hooks({
          onPhase: async (phase) => {
            // Écriture d'un AUTRE client (le test), après la sauvegarde.
            if (phase === 'restore') await a.db(WSRC).collection('events').insertOne({ i: 999 });
          },
        }),
      });
      const op = await settle(res.opId);
      const report = verificationReport(res.opId);
      expect(report.sourceUnchanged).toBe('changed');
      expect(check(report, 'source.unchanged').detail).toMatch(/fenêtre de maintenance/);
      const warnings = events.filter((e) => e.opId === res.opId && e.body.type === 'warning');
      expect(warnings.map((w) => (w.body as { code: string }).code)).toContain('SOURCE_WRITES_DETECTED');
      // La copie correspond à la source au début, plus à la source actuelle : vérification en échec.
      expect(op.status).toBe('failed');
      expect(op.error?.code).toBe('VERIFICATION_FAILED');
      expect(op.destState).toBe('complete');
      expect(check(report, 'verify.counts').detail).toMatch(/identique à la source au début de la migration/);
      expectNoTmp(res.opId);
    },
    120_000,
  );

  it(
    'annulation pendant le restore : cancelled, destination partial conservée, collections présentes listées',
    async () => {
      const dr = (await dryRun(plan(conn.srcA!, BIG, conn.dstB!, D.cancelRestore))).json.data!;
      const b = await rsB.admin();
      let opId = '';
      const res = await startMigration({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.cancelRestore }, key('cr'), {
        hooks: hooks({
          onPhase: (phase) => {
            if (phase !== 'restore') return;
            // Annulation dès que des documents sont réellement écrits dans la destination.
            const poll = setInterval(() => {
              void b
                .db(D.cancelRestore)
                .collection('bulk')
                .estimatedDocumentCount()
                .then((n) => {
                  if (n > 0) {
                    clearInterval(poll);
                    getRuntime().registry().cancel(opId);
                  }
                })
                .catch(() => {});
            }, 50);
          },
        }),
      });
      opId = res.opId;
      const op = await settle(opId);
      expect(op.status).toBe('cancelled');
      expect(op.destState).toBe('partial');
      const report = verificationReport(opId);
      expect(report.result).toBe('not_run');
      const state = check(report, 'destination.state');
      expect(state.detail).toMatch(/n’a PAS été supprimée/);
      expect(state.detail).toContain('« bulk »');
      expect(state.detail).not.toContain('system.');
      const warnings = events.filter((e) => e.opId === opId && e.body.type === 'warning').map((e) => (e.body as { code: string }).code);
      expect(warnings).toContain('PARTIAL_DESTINATION');
      // Aucune suppression automatique.
      const left = await b.db(D.cancelRestore).collection('bulk').countDocuments();
      expect(left).toBeGreaterThan(0);
      expect(left).toBeLessThan(BIG_DOCS);
      // La sauvegarde (dump terminé) est conservée ; fichiers temporaires supprimés.
      expect(getRuntime().history().backups.list({ origin: 'migration' }).some((x) => x.opId === opId)).toBe(true);
      for (const f of configFilesOf(opId)) expect(fs.existsSync(f)).toBe(false);
      expect(configFilesOf(opId).length).toBe(2);
      expectNoTmp(opId);
      expect(report.sourceUnchanged).toBe('yes');

      // Progression au moment de l'arrêt, persistée (défaut constaté : 0 / 0 / [] après annulation).
      const stored = getRuntime().history().operations.get(opId)!;
      expect(stored.phase).toBe('restore');
      expect(stored.docsDone).toBe(left);
      expect(stored.bytesDone).toBeGreaterThan(0);
      const rows = getRuntime().history().operations.listCollections(opId);
      // Vue : état enregistré = état CONSTATÉ dans la destination à l'arrêt (« done » seulement
      // si la vue existe, « pending » sinon), jamais un « done » hérité de la sauvegarde.
      const viewExists = (await b.db(D.cancelRestore).listCollections({ name: 'bulk_view' }).toArray()).length === 1;
      expect(rows).toEqual([
        expect.objectContaining({ sourceNs: `${BIG}.bulk`, targetNs: `${D.cancelRestore}.bulk`, docsTotal: BIG_DOCS, docsDone: left }),
        expect.objectContaining({ sourceNs: `${BIG}.bulk_view`, targetNs: `${D.cancelRestore}.bulk_view`, docsDone: 0, status: viewExists ? 'done' : 'pending' }),
      ]);
      const detail = operationDetail(opId);
      expect(detail.operation.status).toBe('cancelled');
      expect(detail.operation.phase).toBe('restore');
      expect(detail.operation.docsDone).toBe(left);
      expect(detail.progress).not.toBeNull();
      expect(detail.progress.docsDone).toBe(left);
      // Volume réel pendant le restore : octets mesurés, fraction > 0 (plus de « — / total »).
      const last = progressDuring(opId, 'restore').at(-1)!;
      expect(last.bytesDone).toBeGreaterThan(0);
      expect(last.phaseFraction).toBeGreaterThan(0);
      expect(last.phaseFraction).toBeLessThan(1);
    },
    120_000,
  );

  it(
    'annulation pendant le dump : archive partielle supprimée, destination intacte',
    async () => {
      const dr = (await dryRun(plan(conn.srcA!, BIG, conn.dstB!, D.cancelDump))).json.data!;
      const res = await startMigration({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.cancelDump }, key('cd'), {
        hooks: hooks({
          onToolStart: (tool) => {
            if (tool === 'mongodump') setTimeout(() => getRuntime().registry().cancel(res.opId), 150);
          },
        }),
      });
      const op = await settle(res.opId);
      expect(op.status).toBe('cancelled');
      expect(op.destState).toBe('untouched');
      expect(fs.existsSync(path.join(getDataPaths().backupsDir, `${res.opId}.archive.gz`))).toBe(false);
      expect(getRuntime().history().backups.list({}).some((x) => x.opId === res.opId)).toBe(false);
      expect(await (await rsB.admin()).db(D.cancelDump).listCollections().toArray()).toEqual([]);
      const report = verificationReport(res.opId);
      expect(check(report, 'destination.state').detail).toMatch(/n’a pas été modifiée/);
      expect(check(report, 'execution.archive').detail).toMatch(/a été supprimée/);
      // Vue jamais créée (annulation pendant le dump) : « pending », jamais « done ».
      expect(getRuntime().history().operations.listCollections(res.opId).find((r) => r.sourceNs === `${BIG}.bulk_view`)).toMatchObject({
        targetNs: null,
        docsDone: 0,
        status: 'pending',
      });
      for (const f of configFilesOf(res.opId)) expect(fs.existsSync(f)).toBe(false);
      expect(configFilesOf(res.opId).length).toBe(1);
      expectNoTmp(res.opId);
    },
    120_000,
  );

  it(
    'échec (droits retirés sur la destination pendant l’opération) : failed, état partiel signalé, source intacte',
    async () => {
      const dr = (await dryRun(plan(conn.srcA!, SRC, conn.failB!, D.fail))).json.data!;
      expect(dr.blocking).toBe(false);
      const b = await rsB.admin();
      const res = await startMigration({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.fail }, key('fail'), {
        hooks: hooks({
          onPhase: async (phase) => {
            if (phase === 'restore') {
              await b.db('admin').command({ revokeRolesFromUser: 'dbx_failer', roles: [{ role: 'readWrite', db: D.fail }] });
            }
          },
        }),
      });
      const op = await settle(res.opId);
      expect(op.status).toBe('failed');
      expect(op.error?.code).toBe('RESTORE_FAILED');
      expect(op.destState).toBe('partial');
      expectNoSecret(JSON.stringify(op), 'opération');
      const report = verificationReport(res.opId);
      expect(report.result).toBe('not_run');
      expect(report.sourceUnchanged).toBe('yes');
      expect(check(report, 'execution.outcome').status).toBe('fail');
      expect(check(report, 'destination.state').detail).toMatch(/n’a PAS été supprimée/);
      // Ce que mongorestore a pu créer est toujours là (aucune suppression).
      const present = (await b.db(D.fail).listCollections().toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.'));
      // Vue : jamais « done » si elle n'existe pas dans la destination.
      const viewRow = getRuntime().history().operations.listCollections(res.opId).find((r) => r.sourceNs === `${SRC}.clients_view`);
      expect(viewRow).toMatchObject({ targetNs: `${D.fail}.clients_view`, docsDone: 0, status: present.includes('clients_view') ? 'done' : 'pending' });
      expect(check(report, 'destination.state').detail).toContain(present.length ? `« ${present[0]} »` : 'aucune');
      for (const f of configFilesOf(res.opId)) expect(fs.existsSync(f)).toBe(false);
      expect(configFilesOf(res.opId).length).toBe(2);
      expectNoTmp(res.opId);
    },
    120_000,
  );

  it(
    'option hashSource : dbHash sur la source en S0 et S1 seulement si demandé, borné par maxTimeMS, rapport explicite',
    async () => {
      const dr = (await dryRun(plan(conn.srcA!, SRC, conn.dstB!, D.hashSrc, { hashSource: true }))).json.data!;
      expect(dr.blocking).toBe(false);
      expect(dr.plan.hashSource).toBe(true);
      const before = appCommands.length;
      const res = await startMigration({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.hashSrc }, key('hs'), { hooks: hooks() });
      const op = await settle(res.opId);
      expect(op.status, JSON.stringify(op.error)).toBe('succeeded');
      const srcHashes = appCommands.slice(before).filter((c) => c.name === 'dbHash' && c.port === rsA.port && c.db === SRC);
      expect(srcHashes).toHaveLength(2); // S0 et S1, niveau quick
      expect(srcHashes.every((c) => c.maxTimeMS === 60_000)).toBe(true);
      const report = verificationReport(res.opId);
      expect(check(report, 'source.unchanged').detail).toMatch(/dbHash de la source/);
      const logs = getRuntime().history().logs.list(res.opId).map((l) => l.message);
      expect(logs.some((m) => /dbHash s’exécute sur la source \(S0 et S1\)/.test(m))).toBe(true);
    },
    120_000,
  );

  it(
    'source MODIFIÉE pendant la migration sans changement de nombre (niveau quick) : échec honnête, source.unchanged en fail',
    async () => {
      const dr = (await dryRun(plan(conn.srcA!, USRC, conn.dstB!, D.updated))).json.data!;
      expect(dr.plan.verify).toBe('quick');
      const a = await rsA.admin();
      const res = await startMigration({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.updated }, key('upd'), {
        hooks: hooks({
          onPhase: async (phase) => {
            // Un AUTRE client modifie un document de la source après la sauvegarde : mêmes comptes.
            if (phase === 'restore') await a.db(USRC).collection('events').updateOne({ i: 3 }, { $set: { state: 'changed' } });
          },
        }),
      });
      const op = await settle(res.opId);
      const report = verificationReport(res.opId);
      expect(check(report, 'verify.counts').status).toBe('pass');
      expect(report.sourceUnchanged).toBe('changed');
      const src = check(report, 'source.unchanged');
      expect(src.status).toBe('fail');
      expect(src.detail).toMatch(/reflète la source au moment de la sauvegarde/);
      expect(src.detail).toMatch(/fenêtre de maintenance/);
      expect(report.result).toBe('failed');
      expect(op.status).toBe('failed');
      expect(op.error?.code).toBe('VERIFICATION_FAILED');
      expect(op.error?.message).toMatch(/des écritures ont été détectées sur la base source/);
      expect(op.destState).toBe('complete');
      expectNoTmp(res.opId);
    },
    120_000,
  );

  it(
    'destination devenue non vide entre le contrôle à blanc et le lancement : message tiré du détail, sans nom de classe ; surveillance « non démarré »',
    async () => {
      const dr = (await dryRun(plan(conn.srcA!, SRC, conn.dstB!, D.raced))).json.data!;
      expect(dr.blocking).toBe(false);
      const b = await rsB.admin();
      await b.db(D.raced).collection('intruder').insertOne({ late: true });
      const res = await startMigration({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.raced }, key('raced'), { hooks: hooks() });
      const op = await settle(res.opId);
      expect(op.status).toBe('failed');
      expect(op.error?.code).toBe('PREFLIGHT_BLOCKED');
      expect(op.error?.message).not.toMatch(/MigrationError|Base de destination vide/);
      expect(op.error?.message).toMatch(/^Échec des contrôles préalables : La base de destination « [^»]+ » contient déjà 1 collection ou vue : « intruder »/);
      const report = verificationReport(res.opId);
      const src = check(report, 'source.unchanged');
      expect(src.status).toBe('skipped');
      expect(src.detail).toMatch(/^Non démarré :/);
      expect(src.detail).not.toMatch(/standalone/);
      expect(await b.db(D.raced).collection('intruder').countDocuments()).toBe(1);
    },
    120_000,
  );

  it(
    'arrêt de l’application pendant le dump : interrupted (pas cancelled), raison journalisée, archive partielle .partial supprimée',
    async () => {
      const dr = (await dryRun(plan(conn.srcA!, BIG, conn.dstB!, D.shutdown))).json.data!;
      const dir = getDataPaths().backupsDir;
      let seenDuringDump: string[] = [];
      const res = await startMigration({ dryRunId: dr.id, planHash: dr.planHash, confirmation: D.shutdown }, key('sd'), {
        hooks: hooks({
          onToolStart: (tool) => {
            if (tool !== 'mongodump') return;
            setTimeout(() => {
              // Pendant le dump : seul le nom `.partial` existe (purgé au démarrage après un kill -9).
              seenDuringDump = fs.readdirSync(dir).filter((f) => f.startsWith(res.opId));
              getRuntime().registry().interrupt(res.opId, getRuntime().history().logs);
            }, 150);
          },
        }),
      });
      const op = await settle(res.opId);
      expect(seenDuringDump).toEqual([`${res.opId}.archive.gz.partial`]);
      expect(op.status).toBe('interrupted');
      expect(op.error?.code).toBe('INTERRUPTED');
      expect(op.destState).toBe('untouched');
      expect(fs.readdirSync(dir).filter((f) => f.startsWith(res.opId))).toEqual([]);
      const report = verificationReport(res.opId);
      expect(report.checks.find((c) => c.id === 'execution.outcome')?.label).toBe('Migration interrompue (arrêt de l’application)');
      expect(check(report, 'execution.outcome').detail).toMatch(/pas une annulation par l’utilisateur/);
      const logs = getRuntime().history().logs.list(res.opId).map((l) => l.message);
      expect(logs.some((m) => /^Arrêt de l’application/.test(m))).toBe(true);
      expect(getRuntime().history().operations.get(res.opId)?.status).toBe('interrupted');
      expectNoTmp(res.opId);
    },
    120_000,
  );

  it('IMMUABILITÉ DE LA SOURCE : S0 = S1, zéro événement, zéro entrée d’oplog, aucune commande d’écriture du pilote', async () => {
    const a = await rsA.admin();
    expect(await takeSnapshot(a, SRC)).toEqual(srcSnapshot);
    expect(await takeSnapshot(a, BIG)).toEqual(bigSnapshot);
    expect(await srcWatch.close()).toEqual([]);
    expect(await bigWatch.close()).toEqual([]);
    expect(await oplogEntriesFor(a, SRC, oplogStart)).toEqual([]);
    expect(await oplogEntriesFor(a, BIG, oplogStart)).toEqual([]);

    // Le pilote de l'application n'a émis AUCUNE commande d'écriture, sur aucun serveur.
    expect(appCommands.length).toBeGreaterThan(0);
    expect(appCommands.filter((c) => c.write)).toEqual([]);
    const toSource = appCommands.filter((c) => c.port === rsA.port && (c.db === SRC || c.db === BIG));
    // dbHash n'est envoyé à la source que sur demande explicite (niveau hash, option hashSource),
    // toujours borné par maxTimeMS (CYB-003) ; BIG (annulations, défaut) n'en reçoit jamais.
    const hashes = toSource.filter((c) => c.name === 'dbHash');
    expect(hashes.length).toBeGreaterThan(0);
    expect(hashes.every((c) => typeof c.maxTimeMS === 'number' && c.maxTimeMS > 0)).toBe(true);
    expect(hashes.filter((c) => c.db === BIG)).toEqual([]);
    expect(toSource.some((c) => c.name === 'aggregate')).toBe(true); // countDocuments, change stream
  });

  it('mot de passe à caractères spéciaux absent des journaux, de SQLite, des réponses, des événements et des arguments', async () => {
    const h = getRuntime().history();
    const rows = h.db.prepare('SELECT message FROM operation_logs').all() as { message: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expectNoSecret(rows.map((r) => r.message).join('\n'), 'operation_logs');
    for (const table of ['operations', 'reports', 'backups', 'connections']) {
      expectNoSecret(JSON.stringify(h.db.prepare(`SELECT * FROM ${table}`).all()), table);
    }
    h.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    for (const f of fs.readdirSync(getDataPaths().dataDir).filter((n) => n.startsWith('history.db'))) {
      expectNoSecret(fs.readFileSync(path.join(getDataPaths().dataDir, f)).toString('latin1'), f);
      expectNoSecret(fs.readFileSync(path.join(getDataPaths().dataDir, f)).toString('utf8'), f);
    }
    expect(responses.length).toBeGreaterThan(5);
    expectNoSecret(responses.join('\n'), 'réponses');
    expectNoSecret(JSON.stringify(events), 'événements');
    expect(toolArgs.length).toBeGreaterThan(0);
    expectNoSecret(JSON.stringify(toolArgs), 'arguments et ps');
    // Aucun dossier temporaire restant.
    const tmp = getDataPaths().tmpDir;
    expect(fs.existsSync(tmp) ? fs.readdirSync(tmp) : []).toEqual([]);
  });
});
