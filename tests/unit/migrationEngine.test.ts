import { BSON } from 'mongodb';
import { afterAll, describe, expect, it } from 'vitest';
import {
  canonicalJson,
  compareFingerprints,
  normalizeCollectionOptions,
  normalizeIndex,
  type DatabaseFingerprint,
} from '@/server/engines/mongodb/fingerprint';
import type { Privilege } from '@/server/engines/mongodb/privileges';
import { createHistoryStore, type HistoryStore } from '@/server/history';
import { openHistoryDatabase } from '@/server/history/sqlite';
import { computePlanHash, normalizePlan } from '@/server/migration/planner';
import {
  destinationPrivilegeCheck,
  grantedWriteActions,
  sourcePrivilegeCheck,
  sourceReadOnlyCheck,
  versionChecks,
} from '@/server/migration/preflight';
import { serverLockKey } from '@/server/migration/service';
import {
  contentVerificationChecks,
  overallResult,
  quickVerificationChecks,
  resolveDeepVerifier,
  sourceNotMonitoredCheck,
  sourceVerdict,
} from '@/server/migration/verify';
import { preflightFailureMessage } from '@/server/migration/executor';
import { EventBus } from '@/server/operations/eventBus';
import { IDEMPOTENCY_FINGERPRINT_PARAM, OperationRegistry, type SubmitRequest } from '@/server/operations/registry';
import { assertArgsAllowed, buildRestoreArgs } from '@/server/process/argBuilder';
import type { CompareReport, ConnectionProfile, MigrationPlan, OperationContext, ServerInfo } from '@/server/types';
import { migrationPlanSchema, migrationStartSchema } from '@/server/validation/migration';

/* ------------------------------------------------------------------ */

function profile(over: Partial<ConnectionProfile> = {}): ConnectionProfile {
  return {
    id: 'conn-aaaaaaaa',
    name: 'A',
    engine: 'mongodb',
    mode: 'fields',
    scheme: 'mongodb',
    hosts: ['127.0.0.1:27017'],
    username: 'u',
    authSource: 'admin',
    tls: { enabled: false },
    options: { replicaSet: 'rs0' },
    secretStorage: 'session',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

const plan: MigrationPlan = {
  source: { connectionId: 'conn-aaaaaaaa', db: 'app', collections: ['b', 'a'] },
  destination: { connectionId: 'conn-bbbbbbbb', db: 'app_copy' },
  verify: 'quick',
  tuning: { numParallelCollections: 2 },
};
const srcP = profile();
const dstP = profile({ id: 'conn-bbbbbbbb', name: 'B', hosts: ['127.0.0.1:27018'] });

describe('planner : planHash', () => {
  it('stable : ordre des clés et des collections sans effet, 64 hex', () => {
    const h1 = computePlanHash(plan, srcP, dstP);
    const reordered: MigrationPlan = {
      tuning: { numParallelCollections: 2 },
      verify: 'quick',
      destination: { db: 'app_copy', connectionId: 'conn-bbbbbbbb' },
      source: { collections: ['a', 'b'], db: 'app', connectionId: 'conn-aaaaaaaa' },
    };
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    expect(computePlanHash(reordered, srcP, dstP)).toBe(h1);
    expect(normalizePlan(plan).source.collections).toEqual(['a', 'b']);
  });

  it('change avec le plan ou le serveur/compte, pas avec le nom affiché ni les dates', () => {
    const h = computePlanHash(plan, srcP, dstP);
    expect(computePlanHash({ ...plan, destination: { ...plan.destination, db: 'other' } }, srcP, dstP)).not.toBe(h);
    expect(computePlanHash({ ...plan, verify: 'deep' }, srcP, dstP)).not.toBe(h);
    expect(computePlanHash({ ...plan, source: { ...plan.source, collections: ['a'] } }, srcP, dstP)).not.toBe(h);
    expect(computePlanHash(plan, { ...srcP, hosts: ['localhost:27017'] }, dstP)).not.toBe(h);
    expect(computePlanHash(plan, srcP, { ...dstP, username: 'other' })).not.toBe(h);
    expect(computePlanHash(plan, { ...srcP, name: 'Renamed', updatedAt: '2027-01-01T00:00:00Z', lastTestedAt: 'x' }, dstP)).toBe(h);
  });
});

describe('planner : option hashSource (dbHash sur la source)', () => {
  it('désactivée par défaut, sans effet sur les empreintes existantes ; activée : autre empreinte', () => {
    const h = computePlanHash(plan, srcP, dstP);
    expect(computePlanHash({ ...plan, hashSource: false }, srcP, dstP)).toBe(h);
    expect(normalizePlan({ ...plan, hashSource: false })).not.toHaveProperty('hashSource');
    expect(computePlanHash({ ...plan, hashSource: true }, srcP, dstP)).not.toBe(h);
    expect(normalizePlan({ ...plan, hashSource: true }).hashSource).toBe(true);
  });
  it('validation : booléen facultatif, absent par défaut', () => {
    const base = { source: { connectionId: 'conn-aaaaaaaa', db: 'app' }, destination: { connectionId: 'conn-bbbbbbbb', db: 'copy' } };
    expect(migrationPlanSchema.parse(base).hashSource).toBeUndefined();
    expect(migrationPlanSchema.parse({ ...base, hashSource: true }).hashSource).toBe(true);
    expect(migrationPlanSchema.safeParse({ ...base, hashSource: 'yes' }).success).toBe(false);
  });
});

describe('exécution : message d’échec du contrôle préalable', () => {
  it('construit à partir du DÉTAIL constaté, jamais du libellé (qui décrit l’attendu)', () => {
    const msg = preflightFailureMessage([
      {
        id: 'destination.empty',
        label: 'Base de destination vide',
        status: 'fail',
        detail: 'La base de destination « copy » contient déjà 1 collection ou vue : « x ». Choisir une base nouvelle et vide : DataBridge n’écrase jamais des données existantes.',
      },
    ]);
    expect(msg).not.toMatch(/Base de destination vide/);
    expect(msg).toMatch(/^Échec des contrôles préalables : La base de destination « copy » contient déjà 1 collection ou vue/);
    expect(msg).toMatch(/Rien n’a été écrit\.$/);
    expect(msg).not.toMatch(/MigrationError/);
  });
});

describe('validation : --drop et options libres impossibles', () => {
  it('le plan refuse toute option inconnue (drop, preserveUUID…)', () => {
    const base = { source: { connectionId: 'conn-aaaaaaaa', db: 'app' }, destination: { connectionId: 'conn-bbbbbbbb', db: 'copy' } };
    expect(migrationPlanSchema.safeParse(base).success).toBe(true);
    expect(migrationPlanSchema.safeParse({ ...base, tuning: { drop: true } }).success).toBe(false);
    expect(migrationPlanSchema.safeParse({ ...base, drop: true }).success).toBe(false);
    expect(migrationPlanSchema.safeParse({ ...base, tuning: { extraArgs: ['--drop'] } }).success).toBe(false);
    expect(migrationStartSchema.safeParse({ dryRunId: 'abcdefgh', planHash: 'a'.repeat(64), confirmation: 'x', drop: true }).success).toBe(
      false,
    );
  });

  it('les arguments de restauration ne contiennent jamais --drop, quelles que soient les options', () => {
    for (const collections of ['all', ['a'], ['a', 'b c', 'd*e']] as const) {
      for (const writeConcern of ['majority', 'w1'] as const) {
        for (const workers of [undefined, 1, 16]) {
          const built = buildRestoreArgs({
            configFile: '/tmp/x/c.yaml',
            archiveFile: '/tmp/x/a.gz',
            sourceDb: 'src',
            targetDb: 'dst',
            collections,
            writeConcern,
            ...(workers ? { numInsertionWorkersPerCollection: workers } : {}),
          });
          for (const a of built.args) {
            expect(a.toLowerCase().startsWith('--drop')).toBe(false);
            expect(a.startsWith('--preserveUUID')).toBe(false);
          }
          expect(built.args).toContain('--bypassDocumentValidation');
        }
      }
    }
    expect(() => assertArgsAllowed('mongorestore', ['--drop'])).toThrow();
  });
});

describe('fingerprint : normalisation', () => {
  it('options sans uuid, validateur à part, clés triées', () => {
    const uuid = new BSON.UUID();
    const a = normalizeCollectionOptions({ uuid, capped: true, size: 4096, validator: { $jsonSchema: { required: ['x'] } } });
    const b = normalizeCollectionOptions({ size: 4096, capped: true, validator: { $jsonSchema: { required: ['x'] } } });
    expect(a).toEqual(b);
    expect(a.options).not.toContain('uuid');
    expect(a.validator).toContain('required');
    expect(normalizeCollectionOptions({}).validator).toBeNull();
  });

  it('index : v et ns ignorés, ordre de la clé conservé', () => {
    const i1 = normalizeIndex({ v: 2, ns: 'x.y', name: 'ab', key: { a: 1, b: -1 }, unique: true });
    const i2 = normalizeIndex({ name: 'ab', unique: true, key: { a: 1, b: -1 }, v: 1 });
    const swapped = normalizeIndex({ name: 'ab', key: { b: -1, a: 1 }, unique: true });
    expect(i1).toEqual(i2);
    expect(swapped.spec).not.toBe(i1.spec);
    expect(canonicalJson({ b: 1, a: { d: 1, c: 2 } })).toBe(canonicalJson({ a: { c: 2, d: 1 }, b: 1 }));
  });
});

function fp(over: Partial<DatabaseFingerprint> = {}): DatabaseFingerprint {
  return {
    db: 'app',
    capturedAt: 'now',
    collections: [
      { name: 'a', type: 'collection', options: '{}', validator: null, indexes: [{ name: '_id_', spec: 'k' }], count: 3 },
      { name: 'v', type: 'view', options: '{"viewOn":"a"}', validator: null, indexes: [], count: null },
    ],
    missing: [],
    dbHash: { requested: true, available: true, collections: { a: 'h1' }, reason: null },
    lastWriteOpTime: null,
    ...over,
  };
}

describe('fingerprint : comparaison S0 / S1', () => {
  it('identiques : égales, contenu comparé par dbHash', () => {
    const d = compareFingerprints(fp(), fp());
    expect(d).toEqual({ equal: true, differences: [], contentCompared: true, contentHashRequested: true });
  });
  it('compte, index et dbHash différents : détectés', () => {
    const b = fp();
    b.collections[0] = { ...b.collections[0]!, count: 4, indexes: [] };
    b.dbHash = { requested: true, available: true, collections: { a: 'h2' }, reason: null };
    const d = compareFingerprints(fp(), b);
    expect(d.equal).toBe(false);
    expect(d.differences.join(' ')).toMatch(/nombre de documents modifié.*index modifiés|index modifiés.*nombre de documents modifié/);
    expect(d.differences.join(' ')).toMatch(/empreinte du contenu modifiée/);
  });
});

describe('verify : comparaison rapide', () => {
  it('tout identique : pass, et le détail précise que des comptes égaux ne prouvent rien', () => {
    const checks = quickVerificationChecks({ source: fp(), destination: fp({ db: 'copy' }), expected: ['a', 'v'] });
    expect(checks.every((c) => c.status === 'pass')).toBe(true);
    expect(checks.find((c) => c.id === 'verify.counts')?.detail).toMatch(/Des nombres égaux ne prouvent pas un contenu identique\./);
    expect(overallResult(checks)).toBe('passed');
  });
  it('écart de comptes : fail, avec la mention de S0', () => {
    const src = fp();
    src.collections[0] = { ...src.collections[0]!, count: 4 };
    const checks = quickVerificationChecks({ source: src, destination: fp(), expected: ['a', 'v'], sourceAtStart: fp() });
    const counts = checks.find((c) => c.id === 'verify.counts');
    expect(counts?.status).toBe('fail');
    expect(counts?.detail).toMatch(/identique à la source au début de la migration/);
    expect(overallResult(checks)).toBe('failed');
  });
  it('collection manquante ou en trop : fail', () => {
    const dst = fp({ collections: [fp().collections[0]!, { ...fp().collections[0]!, name: 'extra' }] });
    const c = quickVerificationChecks({ source: fp(), destination: dst, expected: ['a', 'v'] }).find((x) => x.id === 'verify.collections');
    expect(c?.status).toBe('fail');
    expect(c?.detail).toMatch(/absentes de la destination : « v ».*inattendues dans la destination : « extra »/);
  });
});

describe('verify : hash / deep (point de branchement)', () => {
  const ctx = { signal: new AbortController().signal } as unknown as OperationContext;
  const request = { a: { connectionId: 'x', db: 'a' }, b: { connectionId: 'y', db: 'b' }, level: 'hash' as const, fieldPaths: false, sampleLimit: 10 };
  const fake = (identical: boolean | null) => ({
    compare: async (): Promise<CompareReport> => ({ id: 'r', level: 'deep', identical, collections: [] }),
  });

  it('vérificateur branché par défaut ; sans vérificateur (injection) : skipped, jamais pass', async () => {
    expect(typeof resolveDeepVerifier()?.compare).toBe('function');
    for (const level of ['hash', 'deep'] as const) {
      const { checks } = await contentVerificationChecks(level, null, request, ctx);
      const main = checks.find((c) => c.id === `verify.${level}`);
      expect(main?.status).toBe('skipped');
      expect(main?.detail).toMatch(/Le contenu n’a PAS été vérifié\./);
      expect(checks.some((c) => c.status === 'pass')).toBe(false);
    }
    const quick = await contentVerificationChecks('quick', null, request, ctx);
    expect(quick.checks.map((c) => c.status)).toEqual(['skipped', 'skipped']);
  });
  it('vérificateur branché : identical true → pass, false → fail, null → warn', async () => {
    expect((await contentVerificationChecks('deep', fake(true), request, ctx)).checks.find((c) => c.id === 'verify.deep')?.status).toBe('pass');
    expect((await contentVerificationChecks('deep', fake(false), request, ctx)).checks.find((c) => c.id === 'verify.deep')?.status).toBe('fail');
    expect((await contentVerificationChecks('hash', fake(null), request, ctx)).checks.find((c) => c.id === 'verify.hash')?.status).toBe('warn');
  });
});

describe('verify : source inchangée', () => {
  const stopped = { status: 'stopped' as const, reason: null, eventCount: 0, events: [] };
  it('S0 = S1 et surveillance complète sans événement : yes', () => {
    expect(sourceVerdict({ diff: compareFingerprints(fp(), fp()), watch: stopped, relevantEvents: 0 }).verdict).toBe('yes');
  });
  it('événement ou différence : changed, contrôle en ÉCHEC (jamais « passed »), fenêtre de maintenance', () => {
    const r = sourceVerdict({ diff: compareFingerprints(fp(), fp()), watch: stopped, relevantEvents: 1 });
    expect(r.verdict).toBe('changed');
    expect(r.check.status).toBe('fail');
    expect(r.check.detail).toMatch(/fenêtre de maintenance/);
    expect(r.check.detail).toMatch(/reflète la source au moment de la sauvegarde/);
    // Même si tous les autres contrôles passent, le résultat global échoue.
    const quick = quickVerificationChecks({ source: fp(), destination: fp({ db: 'copy' }), expected: ['a', 'v'] });
    expect(overallResult([...quick, r.check])).toBe('failed');
  });
  it('dbHash non demandé sur la source (défaut) : dit honnêtement ce qui a été comparé', () => {
    const noHash = { requested: false, available: false, collections: {}, reason: 'Not requested.' };
    const diff = compareFingerprints(fp({ dbHash: noHash }), fp({ dbHash: noHash }));
    expect(diff).toMatchObject({ equal: true, contentCompared: false, contentHashRequested: false });
    const ok = sourceVerdict({ diff, watch: stopped, relevantEvents: 0 });
    expect(ok.verdict).toBe('yes');
    expect(ok.check.detail).toMatch(/dbHash non exécuté sur la source/);
    const blind = sourceVerdict({ diff, watch: { status: 'unavailable', reason: 'standalone', eventCount: 0, events: [] }, relevantEvents: 0 });
    expect(blind.verdict).toBe('unknown');
    expect(blind.check.status).toBe('warn');
    expect(blind.check.detail).toMatch(/ne change pas les nombres de documents ne peut pas être détectée/);
  });
  it('arrêt avant S0 et la surveillance : « non démarré », contrôle skipped', () => {
    const r = sourceNotMonitoredCheck();
    expect(r.verdict).toBe('unknown');
    expect(r.check.status).toBe('skipped');
    expect(r.check.detail).toMatch(/^Non démarré :/);
  });
  it('surveillance indisponible : unknown, jamais yes', () => {
    const r = sourceVerdict({
      diff: compareFingerprints(fp(), fp()),
      watch: { status: 'unavailable', reason: 'standalone', eventCount: 0, events: [] },
      relevantEvents: 0,
    });
    expect(r.verdict).toBe('unknown');
    expect(sourceVerdict({ diff: null, watch: null, relevantEvents: 0 }).verdict).toBe('unknown');
  });
});

describe('preflight : droits (détails en français)', () => {
  const p = (db: string, actions: string[], collection = ''): Privilege => ({ resource: { db, collection }, actions });
  const readWrite = [
    p('dst', ['find', 'listCollections', 'listIndexes', 'insert', 'update', 'remove', 'createCollection', 'createIndex', 'dropCollection']),
  ];

  it('readWrite seul : fail, conseille dbAdmin ou restore', () => {
    const c = destinationPrivilegeCheck({ kind: 'list', privileges: readWrite }, 'dst');
    expect(c.status).toBe('fail');
    expect(c.detail).toMatch(/bypassDocumentValidation/);
    expect(c.detail).toMatch(/Le rôle readWrite seul ne suffit pas/);
    expect(c.detail).toMatch(/dbAdmin/);
    expect(c.detail).toMatch(/le rôle restore/);
  });
  it('readWrite + dbAdmin : pass ; illisible : warn', () => {
    const withAdmin = [...readWrite, p('dst', ['bypassDocumentValidation', 'collMod'])];
    expect(destinationPrivilegeCheck({ kind: 'list', privileges: withAdmin }, 'dst').status).toBe('pass');
    expect(destinationPrivilegeCheck({ kind: 'unreadable' }, 'dst').status).toBe('warn');
  });
  it('compte source en écriture : warn ; lecture seule : pass ; sans authentification : warn', () => {
    expect(sourceReadOnlyCheck({ kind: 'list', privileges: readWrite }, 'dst').status).toBe('warn');
    expect(grantedWriteActions(readWrite, 'dst')).toContain('insert');
    const read = [p('src', ['find', 'listCollections', 'listIndexes', 'changeStream', 'dbHash'])];
    expect(sourceReadOnlyCheck({ kind: 'list', privileges: read }, 'src').status).toBe('pass');
    expect(sourcePrivilegeCheck({ kind: 'list', privileges: read }, 'src').status).toBe('pass');
    expect(sourceReadOnlyCheck({ kind: 'noAuth' }, 'src').status).toBe('warn');
    expect(sourcePrivilegeCheck({ kind: 'list', privileges: [] }, 'src').status).toBe('fail');
  });
});

describe('preflight : versions', () => {
  const info = (raw: string): ServerInfo => {
    const [major = 0, minor = 0, patch = 0] = raw.split('.').map(Number);
    return { version: { raw, major, minor, patch }, topology: 'replicaSet', fcv: null, storageEngine: null, maxWireVersion: null, atlas: false };
  };
  it('destination plus ancienne : fail ; écart > 1 majeure : warn ; time series < 5.0 : fail', () => {
    expect(versionChecks(info('8.0.1'), info('7.0.1'), false)[0]?.status).toBe('fail');
    expect(versionChecks(info('6.0.1'), info('8.0.1'), false)[0]?.status).toBe('warn');
    expect(versionChecks(info('8.0.1'), info('8.0.4'), false)[0]?.status).toBe('pass');
    const ts = versionChecks(info('4.4.0'), info('4.4.1'), true);
    expect(ts.find((c) => c.id === 'version.timeseries')?.status).toBe('fail');
  });
});

describe('verrous : clé serveur stable', () => {
  it('même replica set via localhost ou 127.0.0.1 : même clé', () => {
    const base = { setName: 'rs0', hosts: ['127.0.0.1:27017'], me: '127.0.0.1:27017', primary: '127.0.0.1:27017', processId: 'p', electionId: null, isMongos: false, capturedAt: 'x' };
    expect(serverLockKey({ ...base, resolvedHosts: ['127.0.0.1:27017'] })).toBe(serverLockKey({ ...base, processId: 'q', resolvedHosts: ['127.0.0.1:27017'] }));
  });
});

/* ------------------------------------------------------------------ */
/* Idempotence après redémarrage (empreinte des paramètres persistée)   */

describe('registre : idempotence après redémarrage', () => {
  let store: HistoryStore | null = null;
  afterAll(() => store?.close());

  function freshRegistry(s: HistoryStore) {
    return new OperationRegistry({ bus: new EventBus({ heartbeatMs: 0 }), repo: s.operations });
  }
  const req = (params: Record<string, unknown>): SubmitRequest => ({
    type: 'migration',
    idempotencyKey: 'key-restart-0001',
    locks: [],
    params,
    run: async () => {},
  });

  it('même clé + autres paramètres : refus ; mêmes paramètres : même opId', async () => {
    store = createHistoryStore(openHistoryDatabase());
    const first = freshRegistry(store);
    const a = first.submit(req({ dryRunId: 'd1', planHash: 'h1' }));
    await first.whenSettled(a.opId);
    expect(store.operations.get(a.opId)?.params[IDEMPOTENCY_FINGERPRINT_PARAM]).toMatch(/^[a-f0-9]{64}$/);

    const restarted = freshRegistry(store);
    expect(() => restarted.submit(req({ dryRunId: 'd2', planHash: 'h1' }))).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));
    const again = restarted.submit(req({ planHash: 'h1', dryRunId: 'd1' }));
    expect(again.created).toBe(false);
    expect(again.opId).toBe(a.opId);
  });

  it('ligne ancienne sans empreinte : comparaison sur le type seulement (rétrocompatible)', () => {
    const s = store as HistoryStore;
    s.operations.create({
      id: 'legacy-op-0001',
      type: 'migration',
      status: 'succeeded',
      destState: 'complete',
      idempotencyKey: 'key-legacy-0001',
      params: { dryRunId: 'old' },
    });
    const r = freshRegistry(s).submit({ ...req({ dryRunId: 'other' }), idempotencyKey: 'key-legacy-0001' });
    expect(r.opId).toBe('legacy-op-0001');
    expect(() => freshRegistry(s).submit({ ...req({}), type: 'backup', idempotencyKey: 'key-legacy-0001' })).toThrow();
  });
});
