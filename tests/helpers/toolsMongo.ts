import crypto from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';

/**
 * Instances MongoDB LOCALES et TEMPORAIRES pour tests/tools/ (mongodb-memory-server),
 * avec ou sans authentification. Garde-fous :
 * - écoute sur 127.0.0.1 uniquement, toute URI hors bouclage est refusée ;
 * - bases `dbx_test_<aléatoire>`, supprimées uniquement par ce helper ;
 * - aucun téléchargement implicite : le binaire mongod doit être en cache
 *   (`MONGOMS_RUNTIME_DOWNLOAD=false` sauf si la variable est déjà définie).
 *
 * Version : celle du binaire présent dans le cache local (8.3.16, défaut de
 * mongodb-memory-server 12.0.0). Surcharge : `DATABRIDGE_TEST_MONGOD_VERSION`.
 */

process.env.MONGOMS_RUNTIME_DOWNLOAD ??= 'false';

export const TEST_MONGOD_VERSION = process.env.DATABRIDGE_TEST_MONGOD_VERSION ?? '8.3.16';
export const TEST_DB_PREFIX = 'dbx_test_';

export interface TestMongo {
  /** URI sans identifiants (`mongodb://127.0.0.1:<port>/`). */
  readonly baseUri: string;
  readonly user: string | null;
  readonly password: string | null;
  /** URI complète, identifiants encodés par `encodeURIComponent` (comme l'application). */
  uriWith(user?: string | null, password?: string | null): string;
  readonly client: MongoClient;
  stop(): Promise<void>;
}

const LOOPBACK_RE = /^mongodb:\/\/(?:[^@/]*@)?(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/?(?:\?.*)?$/;

export function assertLoopbackUri(uri: string): void {
  if (!LOOPBACK_RE.test(uri)) throw new Error('Refus : les tests n’utilisent que des instances locales (127.0.0.1).');
}

export function randomTestDb(label = ''): string {
  const safe = label.replace(/[^A-Za-z0-9_]/g, '').slice(0, 12);
  return `${TEST_DB_PREFIX}${crypto.randomBytes(6).toString('hex')}${safe ? `_${safe}` : ''}`;
}

export async function startTestMongo(opts: { auth?: { user: string; password: string } } = {}): Promise<TestMongo> {
  const server = await MongoMemoryServer.create({
    binary: { version: TEST_MONGOD_VERSION },
    instance: { ip: '127.0.0.1' },
    auth: opts.auth
      ? { enable: true, customRootName: opts.auth.user, customRootPwd: opts.auth.password }
      : undefined,
  });
  const baseUri = server.getUri();
  assertLoopbackUri(baseUri);
  const user = opts.auth?.user ?? null;
  const password = opts.auth?.password ?? null;
  const uriWith = (u: string | null = user, p: string | null = password) => {
    if (!u) return baseUri;
    const cred = `${encodeURIComponent(u)}:${encodeURIComponent(p ?? '')}@`;
    const full = `${baseUri.replace('mongodb://', `mongodb://${cred}`).replace(/\/?$/, '/')}?authSource=admin`;
    assertLoopbackUri(full);
    return full;
  };
  const client = new MongoClient(uriWith(), { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  return {
    baseUri,
    user,
    password,
    uriWith,
    client,
    async stop() {
      await client.close().catch(() => {});
      await server.stop({ doCleanup: true, force: true });
    },
  };
}

/** Supprime une base de test (refuse tout nom hors `dbx_test_`). */
export async function dropTestDb(client: MongoClient, db: string): Promise<void> {
  if (!db.startsWith(TEST_DB_PREFIX)) throw new Error(`Refus de supprimer « ${db} » : base hors préfixe de test.`);
  await client.db(db).dropDatabase();
}

/** Comptes par collection (triés par nom), pour comparer source et destination. */
export async function collectionCounts(client: MongoClient, db: string): Promise<Record<string, number>> {
  const names = (await client.db(db).listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
  const out: Record<string, number> = {};
  for (const n of names) out[n] = await client.db(db).collection(n).countDocuments({});
  return out;
}
