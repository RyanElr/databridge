import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { assertLoopbackUri, assertTestDbName } from './loopbackGuard';

/**
 * Replica sets de test (mongodb-memory-server), un nœud chacun, sur 127.0.0.1.
 * Deux instances distinctes simulent deux clusters. Aucun téléchargement par défaut : le binaire doit
 * déjà être dans le cache par défaut (node_modules/.cache/mongodb-memory-server).
 */

// Interdit tout téléchargement pendant les tests, sauf autorisation explicite
// (`MONGOMS_RUNTIME_DOWNLOAD=true`, utilisé par la tâche d'intégration de la CI).
process.env.MONGOMS_RUNTIME_DOWNLOAD ??= 'false';

export interface TestReplSet {
  /** URI sans identifiants, ex. mongodb://127.0.0.1:PORT/?replicaSet=testset */
  uri: string;
  port: number;
  setName: string;
  /** Identifiants root (null si sans authentification). */
  root: { username: string; password: string } | null;
  /** Client d'administration (root) réservé aux helpers. */
  admin(): Promise<MongoClient>;
  stop(): Promise<void>;
}

export async function startReplSet(opts: { auth?: boolean } = {}): Promise<TestReplSet> {
  const root = opts.auth ? { username: 'dbx_root', password: randomBytes(12).toString('hex') } : null;
  const rs = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      ip: '127.0.0.1',
      ...(root ? { auth: { enable: true, customRootName: root.username, customRootPwd: root.password } } : {}),
    },
  });
  const uri = rs.getUri();
  assertLoopbackUri(uri);
  const port = Number(/:(\d+)\//.exec(uri)?.[1]);
  let adminClient: MongoClient | null = null;
  return {
    uri,
    port,
    setName: rs.replSetOpts.name ?? 'testset',
    root,
    async admin() {
      if (!adminClient) {
        adminClient = new MongoClient(uri, {
          ...(root ? { auth: root, authSource: 'admin' } : {}),
          serverSelectionTimeoutMS: 10_000,
        });
        await adminClient.connect();
      }
      return adminClient;
    },
    async stop() {
      await adminClient?.close(true).catch(() => {});
      await rs.stop({ doCleanup: true, force: true });
    },
  };
}

/** Crée un utilisateur de test dans `admin`, avec des rôles limités à des bases de test. */
export async function createTestUser(
  rs: TestReplSet,
  user: { username: string; password: string; roles: { role: string; db: string }[] },
): Promise<void> {
  for (const r of user.roles) assertTestDbName(r.db);
  const admin = await rs.admin();
  await admin.db('admin').command({ createUser: user.username, pwd: user.password, roles: user.roles });
}

/**
 * Peuple une base de test avec un contenu connu :
 * - `clients` : 3 documents, index unique sur `email` ;
 * - `commandes` : 5 documents, validateur `$jsonSchema`, index composé ;
 * - `journal` : collection plafonnée (capped) de 1 document ;
 * - `vue_clients` : vue sur `clients`.
 */
export async function seedTestDatabase(rs: TestReplSet, dbName: string): Promise<void> {
  assertTestDbName(dbName);
  const db = (await rs.admin()).db(dbName);
  await db.collection('clients').insertMany([
    { _id: 1 as never, nom: 'Alpha', email: 'a@example.test' },
    { _id: 2 as never, nom: 'Bravo', email: 'b@example.test' },
    { _id: 3 as never, nom: 'Charlie', email: 'c@example.test' },
  ]);
  await db.collection('clients').createIndex({ email: 1 }, { unique: true, name: 'email_unique' });
  await db.createCollection('commandes', {
    validator: { $jsonSchema: { bsonType: 'object', required: ['montant'], properties: { montant: { bsonType: 'int' } } } },
    validationLevel: 'strict',
    validationAction: 'error',
  });
  await db.collection('commandes').insertMany([1, 2, 3, 4, 5].map((n) => ({ client: (n % 3) + 1, montant: n * 10 })));
  await db.collection('commandes').createIndex({ client: 1, montant: -1 }, { name: 'client_montant' });
  await db.createCollection('journal', { capped: true, size: 4096 });
  await db.collection('journal').insertOne({ msg: 'init' });
  await db.createCollection('vue_clients', { viewOn: 'clients', pipeline: [{ $project: { nom: 1 } }] });
}
