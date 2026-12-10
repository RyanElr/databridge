import { BSON, MongoClient, type CommandStartedEvent, type Db } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compareIds, rawIdOf } from '@/server/compare/bsonOrder';
import { CompareAbortedError, deepVerify } from '@/server/compare/deep';
import { runComparison, type CompareProgressEvent, type RunComparisonInput } from '@/server/compare/engine';
import { findIdElement, idToEJSON, toBuffer } from '@/server/compare/normalize';
import type { CompareCollectionResult, CompareReport } from '@/server/types';
import { dropTestDb, randomTestDbName } from '../helpers/randomDb';
import { seedTestDatabase, startReplSet, type TestReplSet } from '../helpers/replsets';

/**
 * Moteur de comparaison contre deux replica sets locaux (mongodb-memory-server).
 * Les bases de test sont créées et supprimées par les helpers uniquement ; le code testé
 * ne fait que lire, ce que prouve la surveillance des commandes.
 */

const { Int32, Long, Double, Decimal128, ObjectId, MinKey, MaxKey, Binary, Timestamp, BSONSymbol } = BSON;

const WRITE_COMMANDS = new Set([
  'insert', 'update', 'delete', 'findAndModify', 'create', 'createIndexes', 'drop', 'dropDatabase', 'dropIndexes',
  'renameCollection', 'collMod', 'convertToCapped', 'cloneCollectionAsCapped', 'applyOps', 'bulkWrite', 'mapReduce',
  'createUser', 'updateUser', 'dropUser', 'grantRolesToUser', 'compact', 'reIndex', 'emptycapped',
]);

let rsA: TestReplSet;
let rsB: TestReplSet;
let clientA: MongoClient; // client de lecture surveillé (côté A)
let clientB: MongoClient; // client de lecture surveillé (côté B)
const commands: { name: string; cmd: Record<string, unknown> }[] = [];
const dbs: { rs: () => TestReplSet; name: string }[] = [];

function monitored(rs: TestReplSet): MongoClient {
  const c = new MongoClient(rs.uri, { monitorCommands: true, serverSelectionTimeoutMS: 10_000 });
  c.on('commandStarted', (e: CommandStartedEvent) => commands.push({ name: e.commandName, cmd: e.command as Record<string, unknown> }));
  return c;
}

async function newDb(side: 'A' | 'B'): Promise<{ name: string; db: Db }> {
  const name = randomTestDbName();
  const rs = side === 'A' ? () => rsA : () => rsB;
  dbs.push({ rs, name });
  return { name, db: (await rs().admin()).db(name) };
}

async function pair(): Promise<{ a: { name: string; db: Db }; b: { name: string; db: Db } }> {
  return { a: await newDb('A'), b: await newDb('B') };
}

/** Insertion telle quelle (commande `insert`) : le pilote ne remplace pas un `_id: null` par un ObjectId. */
async function insertExact(db: Db, name: string, docs: Record<string, unknown>[]): Promise<void> {
  if (docs.length > 0) await db.command({ insert: name, documents: docs });
}

/** Copie fidèle d'une base de test vers une autre (options, index, documents BSON typés). */
async function cloneDb(from: Db, to: Db): Promise<void> {
  const infos = await from.listCollections({}, { nameOnly: false }).toArray();
  for (const info of infos.filter((i) => i.type === 'collection' && !i.name.startsWith('system.'))) {
    const opts = { ...((info as { options?: Record<string, unknown> }).options ?? {}) };
    delete opts.uuid;
    await to.createCollection(info.name, opts);
    const indexes = (await from.collection(info.name).listIndexes().toArray()).filter((i) => i.name !== '_id_');
    for (const { key, v: _v, ns: _ns, ...rest } of indexes) await to.collection(info.name).createIndex(key, rest);
    const raw = (await from.collection(info.name).find({}, { raw: true, sort: { _id: 1 } }).toArray()) as unknown as Uint8Array[];
    const docs = raw.map((r) => BSON.deserialize(r, { promoteValues: false, promoteLongs: false, bsonRegExp: true }));
    await insertExact(to, info.name, docs);
  }
  for (const info of infos.filter((i) => i.type === 'view')) {
    const o = (info as { options?: { viewOn: string; pipeline: Record<string, unknown>[] } }).options;
    if (o) await to.createCollection(info.name, { viewOn: o.viewOn, pipeline: o.pipeline });
  }
}

function input(a: string, b: string, extra: Partial<RunComparisonInput> = {}): RunComparisonInput {
  return {
    a: { client: clientA, db: a },
    b: { client: clientB, db: b },
    level: 'deep',
    fieldPaths: true,
    sampleLimit: 1000,
    ...extra,
  };
}

function coll(report: CompareReport, name: string): CompareCollectionResult {
  const c = report.collections.find((x) => x.name === name);
  if (!c) throw new Error(`collection ${name} absente du rapport`);
  return c;
}

function assertNoWrites(): void {
  const writes = commands.filter(
    (c) => WRITE_COMMANDS.has(c.name) || (c.name === 'aggregate' && JSON.stringify(c.cmd.pipeline ?? []).match(/"\$(out|merge)"/)),
  );
  expect(writes.map((w) => w.name)).toEqual([]);
}

/** _id de types mélangés (aucune paire de valeurs égales selon l'ordre MongoDB). */
function mixedIds(): unknown[] {
  return [
    new MinKey(),
    new MaxKey(),
    null,
    new Int32(1),
    Long.fromString('9007199254740993'),
    new Double(9007199254740992),
    new Double(1.5),
    Decimal128.fromString('1.25'),
    Decimal128.fromString('-1E+10'),
    new Double(Number.NaN),
    new Double(Number.NEGATIVE_INFINITY),
    new Double(Number.POSITIVE_INFINITY),
    Long.fromString('-9223372036854775808'),
    '',
    'a',
    'B',
    'é',
    'ab',
    new BSONSymbol('symbole'),
    { a: 1 },
    { a: 1, b: 1 },
    { b: 0 },
    { a: 'x' },
    { a: new Int32(2) },
    { a: { z: 1 } },
    new Binary(Buffer.from([9]), 0),
    new Binary(Buffer.from([0, 0]), 0),
    new Binary(Buffer.from([0]), 4),
    new ObjectId('000000000000000000000001'),
    new ObjectId('ffffffffffffffffffffffff'),
    false,
    true,
    new Date(-1000),
    new Date(0),
    new Date(1_700_000_000_000),
    new Timestamp({ t: 1, i: 1 }),
    new Timestamp({ t: 0xffffffff, i: 0 }),
  ];
}

beforeAll(async () => {
  [rsA, rsB] = await Promise.all([startReplSet(), startReplSet()]);
  clientA = monitored(rsA);
  clientB = monitored(rsB);
  await Promise.all([clientA.connect(), clientB.connect()]);
});

afterAll(async () => {
  await clientA?.close(true).catch(() => {});
  await clientB?.close(true).catch(() => {});
  for (const d of dbs) await dropTestDb(await d.rs().admin(), d.name).catch(() => {});
  await rsA?.stop();
  await rsB?.stop();
});

describe('bsonOrder contre l’ordre réel du serveur', () => {
  it('reproduit exactement l’ordre de find().sort({_id:1}) pour des _id de types mélangés', async () => {
    const { a } = await pair();
    const ids = mixedIds();
    await insertExact(a.db, 'mixed', ids.map((_id, i) => ({ _id, i })));
    const raw = (await clientA
      .db(a.name)
      .collection('mixed')
      .find({}, { raw: true, sort: { _id: 1 }, hint: { _id: 1 }, collation: { locale: 'simple' } })
      .toArray()) as unknown as Uint8Array[];
    expect(raw).toHaveLength(ids.length);
    const serverOrder = raw.map((r) => {
      const buf = toBuffer(r);
      return rawIdOf(buf, findIdElement(buf)!);
    });
    // 1. Chaque paire consécutive est strictement croissante selon bsonOrder.
    for (let i = 0; i < serverOrder.length - 1; i++) {
      expect(compareIds(serverOrder[i]!, serverOrder[i + 1]!), `position ${i}`).toBe(-1);
    }
    // 2. Trier une permutation avec bsonOrder redonne l'ordre du serveur.
    const shuffled = [...serverOrder].reverse();
    shuffled.push(...shuffled.splice(0, 7));
    const mine = shuffled.sort(compareIds).map((x) => idToEJSON(x.buf, findIdElement(x.buf)!));
    expect(mine).toEqual(serverOrder.map((x) => idToEJSON(x.buf, findIdElement(x.buf)!)));
  });
});

describe('runComparison', () => {
  it('deux bases réellement identiques : identical true en approfondi et en hash, null en rapide', async () => {
    const { a, b } = await pair();
    await seedTestDatabase(rsA, a.name);
    await insertExact(a.db, 'mixed', mixedIds().map((_id, i) => ({ _id, i })));
    await cloneDb(a.db, b.db);
    commands.length = 0;

    const deep = await runComparison(input(a.name, b.name));
    expect(deep.identical).toBe(true);
    expect(coll(deep, 'mixed').contentEqual).toBe(true);
    expect(coll(deep, 'clients').countA).toBe(3);
    expect(coll(deep, 'vue_clients').type).toBe('view');

    const hash = await runComparison(input(a.name, b.name, { level: 'hash' }));
    expect(hash.identical).toBe(true);
    expect(coll(hash, 'clients').hash).toBe('equal');

    const quick = await runComparison(input(a.name, b.name, { level: 'quick' }));
    expect(quick.identical).toBeNull();
    expect(quick.summary).toMatch(/Le contenu n’a PAS été vérifié \(comparaison rapide\)/);
    assertNoWrites();
  });

  it('progression : documents d’UN côté (jamais A + B), toutes les collections et vues « done » à la fin', async () => {
    const { a, b } = await pair();
    await a.db.createCollection('capped', { capped: true, size: 65_536, max: 1000 });
    await a.db.collection('capped').insertMany(Array.from({ length: 50 }, (_, i) => ({ i })));
    await a.db.collection('plain').insertMany(Array.from({ length: 38 }, (_, i) => ({ i })));
    await a.db.createCollection('plain_view', { viewOn: 'plain', pipeline: [{ $project: { i: 1 } }] });
    await cloneDb(a.db, b.db);
    for (const level of ['quick', 'hash', 'deep'] as const) {
      const last = new Map<string, CompareProgressEvent>();
      const report = await runComparison(input(a.name, b.name, { level }), {
        onProgress: (e) => {
          if (e.collection) last.set(e.collection, { ...(last.get(e.collection) ?? {}), ...e });
        },
      });
      expect(report.identical, level).toBe(level === 'quick' ? null : true);
      for (const name of ['capped', 'plain', 'plain_view']) {
        expect(last.get(name)?.collectionStatus, `${level} ${name}`).toBe('done');
      }
      if (level === 'deep') {
        expect(last.get('capped')).toMatchObject({ docsDone: 50, docsTotal: 50 });
        expect(last.get('plain')).toMatchObject({ docsDone: 38, docsTotal: 38 });
      }
    }
  });

  it('mêmes comptes mais un document modifié : détecté en approfondi et en hash, jamais true en rapide', async () => {
    const { a, b } = await pair();
    const docs = Array.from({ length: 50 }, (_, i) => ({ _id: i, name: `n${i}`, nested: { v: i } }));
    await a.db.collection<{ _id: number; [k: string]: unknown }>('c').insertMany(docs);
    await b.db.collection<{ _id: number; [k: string]: unknown }>('c').insertMany(docs.map((d) => (d._id === 17 ? { ...d, nested: { v: 'TOP-SECRET-VALUE' } } : d)));
    commands.length = 0;

    const quick = await runComparison(input(a.name, b.name, { level: 'quick' }));
    expect(quick.identical).not.toBe(true);
    expect(quick.identical).toBeNull();

    const deep = await runComparison(input(a.name, b.name));
    expect(deep.identical).toBe(false);
    const c = coll(deep, 'c');
    expect(c.different).toBe(1);
    expect(c.missingInA).toBe(0);
    expect(c.missingInB).toBe(0);
    expect(c.samples).toEqual([{ _idEJSON: '{"$numberInt":"17"}', kind: 'different', fieldPaths: ['nested.v'] }]);
    expect(JSON.stringify(deep)).not.toContain('TOP-SECRET-VALUE');
    expect(JSON.stringify(deep)).not.toContain('n17');

    const hash = await runComparison(input(a.name, b.name, { level: 'hash', fieldPaths: false }));
    expect(hash.identical).toBe(false);
    expect(coll(hash, 'c').hash).toBe('different');
    expect(coll(hash, 'c').contentCheck).toBe('deep');
    expect(coll(hash, 'c').samples[0]?.fieldPaths).toBeUndefined();
    assertNoWrites();
  });

  it('même valeur, type BSON différent (Int32/Long, Double/Decimal128) et ordre des champs : détectés', async () => {
    const { a, b } = await pair();
    await a.db.collection('t').insertMany([
      { _id: 1 as never, v: new Int32(5) },
      { _id: 2 as never, v: new Double(2.5) },
      { _id: 3 as never, x: 1, y: 2 },
      { _id: new Int32(4) as never, k: 1 },
    ]);
    await b.db.collection('t').insertMany([
      { _id: 1 as never, v: Long.fromNumber(5) },
      { _id: 2 as never, v: Decimal128.fromString('2.5') },
      { _id: 3 as never, y: 2, x: 1 },
      { _id: new Double(4) as never, k: 1 }, // même _id pour MongoDB, autre type
    ]);
    const r = await runComparison(input(a.name, b.name));
    const t = coll(r, 't');
    expect(r.identical).toBe(false);
    expect(t.different).toBe(4);
    expect(t.missingInA).toBe(0);
    expect(t.missingInB).toBe(0);
    const paths = Object.fromEntries(t.samples.map((s) => [s._idEJSON, s.fieldPaths]));
    expect(paths['{"$numberInt":"1"}']).toEqual(['v']);
    expect(paths['{"$numberInt":"2"}']).toEqual(['v']);
    expect(paths['{"$numberInt":"3"}']).toEqual(['(ordre des champs)']);
    expect(paths['{"$numberInt":"4"}']).toEqual(['_id']);
    const hash = await runComparison(input(a.name, b.name, { level: 'hash' }));
    expect(coll(hash, 't').hash).toBe('different');
  });

  it('documents manquants de chaque côté, avec _id de types mélangés et petits lots', async () => {
    const { a, b } = await pair();
    const ids = mixedIds();
    const onlyA = new Set([0, 5, 13, 20, 36]);
    const onlyB = new Set([1, 6, 14, 27]);
    await insertExact(a.db, 'm', ids.flatMap((_id, i) => (onlyB.has(i) ? [] : [{ _id, i }])));
    await insertExact(b.db, 'm', ids.flatMap((_id, i) => (onlyA.has(i) ? [] : [{ _id, i }])));
    const r = await runComparison(input(a.name, b.name, { batchSize: 3 }));
    const m = coll(r, 'm');
    expect(m.missingInB).toBe(onlyA.size);
    expect(m.missingInA).toBe(onlyB.size);
    expect(m.different).toBe(0);
    expect(m.samples.filter((s) => s.kind === 'missingInB')).toHaveLength(onlyA.size);
    expect(m.samples.filter((s) => s.kind === 'missingInA')).toHaveLength(onlyB.size);
    expect(m.samples.map((s) => s._idEJSON)).toContain('{"$minKey":1}');
    expect(r.identical).toBe(false);

    // Limite d'échantillons : compteurs exhaustifs, échantillons tronqués.
    const limited = await runComparison(input(a.name, b.name, { sampleLimit: 2 }));
    expect(coll(limited, 'm').samples).toHaveLength(2);
    expect(coll(limited, 'm').samplesTruncated).toBe(true);
    expect(coll(limited, 'm').missingInB).toBe(onlyA.size);
  });

  it('index, validateur, options différents et collection absente d’un côté', async () => {
    const { a, b } = await pair();
    await a.db.createCollection('opts', { capped: true, size: 8192 });
    await b.db.createCollection('opts', { capped: true, size: 16384 });
    await a.db.createCollection('val', { validator: { n: { $type: 'int' } } });
    await b.db.createCollection('val', { validator: { n: { $type: 'long' } } });
    await a.db.collection('idx').createIndexes([{ key: { x: 1 }, name: 'x_1' }, { key: { y: 1 }, name: 'y_1' }, { key: { z: 1 }, name: 'z' }]);
    await b.db.collection('idx').createIndexes([{ key: { x: 1 }, name: 'x_1', unique: true }, { key: { w: 1 }, name: 'w_1' }, { key: { z: 1 }, name: 'z' }]);
    await a.db.collection('onlyA').insertOne({ _id: 1 as never });
    await b.db.collection('onlyB').insertOne({ _id: 1 as never });
    const r = await runComparison(input(a.name, b.name, { level: 'quick' }));
    expect(r.identical).toBe(false);
    expect(coll(r, 'opts').optionsEqual).toBe(false);
    expect(coll(r, 'opts').validatorEqual).toBe(true);
    expect(coll(r, 'val').validatorEqual).toBe(false);
    expect(coll(r, 'val').optionsEqual).toBe(true);
    expect(coll(r, 'idx').indexDiff).toEqual({ onlyA: ['y_1'], onlyB: ['w_1'], different: ['x_1'] });
    expect(coll(r, 'onlyA').presence).toBe('onlyA');
    expect(coll(r, 'onlyA').countA).toBe(1);
    expect(coll(r, 'onlyB').presence).toBe('onlyB');
    // Sélection explicite : seules les collections demandées.
    const sel = await runComparison({ ...input(a.name, b.name, { level: 'deep' }), a: { client: clientA, db: a.name, collections: ['idx'] } });
    expect(sel.collections.map((c) => c.name)).toEqual(['idx']);
  });

  it('annulation entre deux lots', async () => {
    const { a, b } = await pair();
    const docs = Array.from({ length: 3000 }, (_, i) => ({ _id: i, v: i }));
    await a.db.collection<{ _id: number; [k: string]: unknown }>('big').insertMany(docs);
    await b.db.collection<{ _id: number; [k: string]: unknown }>('big').insertMany(docs);
    const ctrl = new AbortController();
    const p = runComparison(input(a.name, b.name, { batchSize: 100 }), {
      signal: ctrl.signal,
      onProgress: (e) => {
        if (e.phase === 'deep' && (e.docsDone ?? 0) > 0) ctrl.abort();
      },
    });
    // La progression n'est publiée qu'au plus toutes les 500 ms : on annule aussi sur délai.
    setTimeout(() => ctrl.abort(), 50);
    await expect(p).rejects.toBeInstanceOf(CompareAbortedError);
  });

  it('deepVerify (vérificateur injectable) : résultat par collection, progression, annulation', async () => {
    const { a, b } = await pair();
    await a.db.collection('x').insertMany([{ _id: 1 as never }, { _id: 2 as never }]);
    await b.db.collection('x').insertMany([{ _id: 1 as never }, { _id: 2 as never }]);
    await a.db.collection('y').insertMany([{ _id: 1 as never, v: 1 }]);
    await b.db.collection('y').insertMany([{ _id: 1 as never, v: 2 }]);
    const seen: string[] = [];
    const res = await deepVerify(
      { client: clientA, db: a.name },
      { client: clientB, db: b.name },
      ['x', { source: 'y', target: 'y' }],
      new AbortController().signal,
      (p) => seen.push(`${p.index}/${p.total}:${p.collection}`),
    );
    expect(res.identical).toBe(false);
    expect(res.collections.map((c) => [c.collection, c.identical, c.different])).toEqual([
      ['x', true, 0],
      ['y', false, 1],
    ]);
    expect(seen).toContain('0/2:x');
    expect(seen).toContain('1/2:y');
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      deepVerify({ client: clientA, db: a.name }, { client: clientB, db: b.name }, ['x'], ctrl.signal),
    ).rejects.toBeInstanceOf(CompareAbortedError);
  });

  it('aucune commande d’écriture n’est émise par toute la suite de comparaisons', () => {
    expect(commands.length).toBeGreaterThan(0);
    assertNoWrites();
  });
});
