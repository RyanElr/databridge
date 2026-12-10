import { MongoClient, type CommandStartedEvent } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mapMongoError } from '@/server/engines/mongodb/errorMapper';
import { checkSamePhysicalDatabase, compareIdentities } from '@/server/engines/mongodb/identity';
import { openMongoSession, type SessionProfile } from '@/server/engines/mongodb/session';
import { buildClientConfig, buildMongoUri, draftToProfile, parseMongoUri } from '@/server/engines/mongodb/uri';
import { redact, secretVariants } from '@/server/security/redact';
import { assertLoopbackHosts } from '../helpers/loopbackGuard';
import { randomTestDbName, dropTestDb } from '../helpers/randomDb';
import { createTestUser, seedTestDatabase, startReplSet, type TestReplSet } from '../helpers/replsets';

const PWD = `p@ss:w/rd%#?&"'\\ é`;
const USER = 'dbx_user';
const READER = 'dbx_reader';
const WRITER = 'dbx_writer';

/** Commandes qui modifieraient des données ou des métadonnées : jamais émises par le module. */
const WRITE_COMMANDS = new Set([
  'insert',
  'update',
  'delete',
  'findAndModify',
  'drop',
  'dropDatabase',
  'create',
  'createIndexes',
  'dropIndexes',
  'collMod',
  'renameCollection',
  'createUser',
  'updateUser',
  'dropUser',
  'grantRolesToUser',
  'bulkWrite',
]);

let rsA: TestReplSet; // avec authentification
let rsB: TestReplSet; // sans authentification (second « cluster »)
let dbA: string;
let dbB: string;

function profileFor(rs: TestReplSet, host: string, extra: Partial<SessionProfile> = {}): SessionProfile {
  const hosts = [`${host}:${rs.port}`];
  assertLoopbackHosts(hosts);
  return {
    id: `test-${host.replace(/[^a-z0-9]/gi, '')}`,
    scheme: 'mongodb',
    hosts,
    tls: { enabled: false },
    options: { replicaSet: rs.setName },
    ...extra,
  };
}

/** Fabrique de client qui enregistre toutes les commandes émises. */
function recordingFactory(seen: string[]) {
  return (config: { uri: string; options: object }) => {
    const client = new MongoClient(config.uri, { ...config.options, monitorCommands: true });
    client.on('commandStarted', (e: CommandStartedEvent) => seen.push(e.commandName));
    return client;
  };
}

function expectNoSecret(text: string): void {
  for (const v of secretVariants(PWD)) expect(text.includes(v), `variante « ${v} » trouvée`).toBe(false);
}

beforeAll(async () => {
  [rsA, rsB] = await Promise.all([startReplSet({ auth: true }), startReplSet()]);
  dbA = randomTestDbName();
  dbB = randomTestDbName();
  await createTestUser(rsA, { username: USER, password: PWD, roles: [{ role: 'readWrite', db: dbA }, { role: 'dbAdmin', db: dbA }] });
  await createTestUser(rsA, { username: WRITER, password: 'ecriture', roles: [{ role: 'readWrite', db: dbA }] });
  await createTestUser(rsA, { username: READER, password: 'lecture-seule', roles: [{ role: 'read', db: dbA }] });
  await seedTestDatabase(rsA, dbA);
  await seedTestDatabase(rsB, dbB);
});

afterAll(async () => {
  if (rsA) await dropTestDb(await rsA.admin(), dbA).catch(() => {});
  if (rsB) await dropTestDb(await rsB.admin(), dbB).catch(() => {});
  await Promise.all([rsA?.stop(), rsB?.stop()]);
});

describe('authentification avec un mot de passe à caractères spéciaux', () => {
  it('se connecte via la configuration du pilote (mot de passe hors URI)', async () => {
    const profile = profileFor(rsA, '127.0.0.1', { username: USER, authSource: 'admin' });
    const config = buildClientConfig(profile, { password: PWD });
    expectNoSecret(config.uri);
    const session = await openMongoSession(profile, { password: PWD }, { ephemeral: true });
    try {
      expect(await session.ping()).toBeGreaterThanOrEqual(0);
    } finally {
      await session.close();
    }
  });

  it('se connecte via l’URI complète encodée (format des outils) et la relit à l’identique', async () => {
    const profile = profileFor(rsA, '127.0.0.1', { username: USER, authSource: 'admin' });
    const full = buildMongoUri(profile, PWD);
    expect(full).toContain(encodeURIComponent(PWD));
    expect(parseMongoUri(full).password).toBe(PWD);
    const client = new MongoClient(full, { serverSelectionTimeoutMS: 8000 });
    try {
      await client.connect();
      const status = await client.db('admin').command({ connectionStatus: 1 });
      expect(status.authInfo.authenticatedUsers[0].user).toBe(USER);
    } finally {
      await client.close(true);
    }
  });

  it('accepte une URI collée avec le mot de passe NON encodé (mode URI)', async () => {
    const raw = `mongodb://${USER}:${PWD}@127.0.0.1:${rsA.port}/?replicaSet=${rsA.setName}&authSource=admin`;
    const { fields, password } = draftToProfile({ mode: 'uri', name: 'x', uri: raw, secretStorage: 'none' });
    expect(password).toBe(PWD);
    expectNoSecret(fields.uriWithoutPassword ?? '');
    expectNoSecret(JSON.stringify(fields));
    const session = await openMongoSession({ ...fields, id: 'draft' }, { password: PWD }, { ephemeral: true });
    await session.close();
  });

  it('mauvais mot de passe : message lisible, sans secret', async () => {
    const profile = profileFor(rsA, '127.0.0.1', { username: USER, authSource: 'admin' });
    const wrong = `${PWD}-faux`;
    let caught: unknown;
    try {
      const s = await openMongoSession(profile, { password: wrong }, { ephemeral: true });
      await s.close();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    const mapped = mapMongoError(caught);
    expect(mapped.code).toBe('AUTH_FAILED');
    expect(mapped.message).toMatch(/^Échec de l’authentification/);
    const all = JSON.stringify(mapped) + redact(String((caught as Error).message));
    expectNoSecret(all);
    expect(all.includes(wrong)).toBe(false);
  });

  it('mot de passe absent : erreur claire avant toute connexion', () => {
    const profile = profileFor(rsA, '127.0.0.1', { username: USER });
    expect(() => buildClientConfig(profile, null)).toThrow(expect.objectContaining({ code: 'SECRET_REQUIRED' }));
  });
});

describe('identité serveur et « même base physique »', () => {
  it('reconnaît le même serveur via localhost et 127.0.0.1', async () => {
    const s1 = await openMongoSession(profileFor(rsB, 'localhost'), null, { ephemeral: true });
    const s2 = await openMongoSession(profileFor(rsB, '127.0.0.1'), null, { ephemeral: true });
    try {
      const [i1, i2] = await Promise.all([s1.identity(), s2.identity()]);
      expect(i1.processId).toMatch(/^[0-9a-f]{24}$/);
      expect(compareIdentities(i1, i2)).toBe('same');
      const check = checkSamePhysicalDatabase({ identity: i1, db: dbB }, { identity: i2, db: dbB });
      expect(check.blocked).toBe(true);
      // Même cluster, autre nom de base : autorisé.
      expect(checkSamePhysicalDatabase({ identity: i1, db: dbB }, { identity: i2, db: `${dbB}_copie` }).blocked).toBe(false);
    } finally {
      await Promise.all([s1.close(), s2.close()]);
    }
  });

  it('reconnaît deux replica sets distincts (même setName, même electionId) comme différents', async () => {
    const sA = await openMongoSession(profileFor(rsA, '127.0.0.1', { username: USER, authSource: 'admin' }), { password: PWD }, { ephemeral: true });
    const sB = await openMongoSession(profileFor(rsB, '127.0.0.1'), null, { ephemeral: true });
    try {
      const [iA, iB] = await Promise.all([sA.identity(), sB.identity()]);
      expect(iA.setName).toBe(iB.setName);
      expect(compareIdentities(iA, iB)).toBe('different');
      expect(checkSamePhysicalDatabase({ identity: iA, db: 'dbx_test_meme' }, { identity: iB, db: 'dbx_test_meme' }).blocked).toBe(false);
    } finally {
      await Promise.all([sA.close(), sB.close()]);
    }
  });
});

describe('exploration (lecture seule)', () => {
  it('décrit exactement la base de test, sans aucune commande d’écriture', async () => {
    const seen: string[] = [];
    const profile = profileFor(rsB, '127.0.0.1');
    const session = await openMongoSession(profile, null, { ephemeral: true, factory: recordingFactory(seen) });
    try {
      const dbs = await session.listDatabases();
      const mine = dbs.find((d) => d.name === dbB);
      expect(mine).toBeDefined();
      expect(mine?.sizeOnDisk).toBeGreaterThan(0);
      expect(mine?.empty).toBe(false);
      expect(dbs.some((d) => ['admin', 'local', 'config'].includes(d.name))).toBe(false);

      const colls = await session.listCollections(dbB);
      expect(colls.map((c) => c.name)).toEqual(['clients', 'commandes', 'journal', 'vue_clients']);
      const byName = Object.fromEntries(colls.map((c) => [c.name, c]));

      const clients = byName.clients!;
      expect(clients.type).toBe('collection');
      expect(clients.count).toBe(3);
      expect(clients.dataSize).toBeGreaterThan(0);
      expect(clients.storageSize).toBeGreaterThan(0);
      expect(clients.totalIndexSize).toBeGreaterThan(0);
      expect(clients.validator).toBeNull();
      expect(clients.indexes.map((i) => i.name)).toEqual(['_id_', 'email_unique']);
      const email = clients.indexes.find((i) => i.name === 'email_unique')!;
      expect(email.key).toEqual({ email: 1 });
      expect(email.unique).toBe(true);
      expect(email.options).toEqual({});

      const commandes = byName.commandes!;
      expect(commandes.count).toBe(5);
      expect(commandes.validator).toEqual({
        $jsonSchema: { bsonType: 'object', required: ['montant'], properties: { montant: { bsonType: 'int' } } },
      });
      expect(commandes.options.validationLevel).toBe('strict');
      expect(commandes.options.validationAction).toBe('error');
      expect(commandes.options).not.toHaveProperty('uuid');
      expect(commandes.indexes.find((i) => i.name === 'client_montant')?.key).toEqual({ client: 1, montant: -1 });

      const journal = byName.journal!;
      expect(journal.count).toBe(1);
      expect(journal.options.capped).toBe(true);
      expect(journal.options.size).toBe(4096);

      const vue = byName.vue_clients!;
      expect(vue.type).toBe('view');
      expect(vue.count).toBeNull();
      expect(vue.indexes).toEqual([]);
      expect(vue.options.viewOn).toBe('clients');
      expect(vue.options.pipeline).toEqual([{ $project: { nom: 1 } }]);

      expect(await session.isDatabaseEmpty(dbB)).toBe(false);
      expect(await session.isDatabaseEmpty(randomTestDbName())).toBe(true);

      const info = await session.serverInfo();
      expect(info.topology).toBe('replicaSet');
      expect(info.version.major).toBeGreaterThanOrEqual(7);
      expect(info.atlas).toBe(false);
      await session.identity();
      await session.checkPrivileges(dbB, 'write');
    } finally {
      await session.close();
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((c) => WRITE_COMMANDS.has(c))).toEqual([]);
  });

  it('refuse les bases système', async () => {
    const session = await openMongoSession(profileFor(rsB, '127.0.0.1'), null, { ephemeral: true });
    try {
      await expect(session.listCollections('admin')).rejects.toThrow(/La base système « admin » ne peut pas être utilisée/);
    } finally {
      await session.close();
    }
  });
});

describe('droits', () => {
  it('rôle readWrite seul : bypassDocumentValidation manquant (exigé par la restauration)', async () => {
    const s = await openMongoSession(profileFor(rsA, '127.0.0.1', { username: WRITER, authSource: 'admin' }), { password: 'ecriture' }, { ephemeral: true });
    try {
      const w = await s.checkPrivileges(dbA, 'write');
      expect(w.status).toBe('fail');
      expect(w.missing).toEqual(['bypassDocumentValidation']);
    } finally {
      await s.close();
    }
  });

  it('utilisateur readWrite + dbAdmin : lecture et écriture accordées', async () => {
    const s = await openMongoSession(profileFor(rsA, '127.0.0.1', { username: USER, authSource: 'admin' }), { password: PWD }, { ephemeral: true });
    try {
      expect((await s.checkPrivileges(dbA, 'read')).status).toBe('pass');
      expect((await s.checkPrivileges(dbA, 'write')).status).toBe('pass');
    } finally {
      await s.close();
    }
  });

  it('utilisateur read : écriture refusée avec la liste des droits manquants', async () => {
    const s = await openMongoSession(
      profileFor(rsA, '127.0.0.1', { username: READER, authSource: 'admin' }),
      { password: 'lecture-seule' },
      { ephemeral: true },
    );
    try {
      expect((await s.checkPrivileges(dbA, 'read')).status).toBe('pass');
      const w = await s.checkPrivileges(dbA, 'write');
      expect(w.status).toBe('fail');
      expect(w.readable).toBe(true);
      expect(w.missing).toEqual(expect.arrayContaining(['insert', 'createCollection', 'createIndex']));
      // Aucun droit sur une autre base.
      expect((await s.checkPrivileges(dbB, 'read')).status).toBe('fail');
    } finally {
      await s.close();
    }
  });

  it('serveur sans authentification : tous les droits', async () => {
    const s = await openMongoSession(profileFor(rsB, '127.0.0.1'), null, { ephemeral: true });
    try {
      const r = await s.checkPrivileges(dbB, 'write');
      expect(r.status).toBe('pass');
      expect(r.detail).toMatch(/^Authentification désactivée sur ce serveur/);
    } finally {
      await s.close();
    }
  });
});

describe('erreurs réseau', () => {
  it('port fermé : connexion refusée, message lisible', async () => {
    const profile: SessionProfile = {
      id: 'closed',
      scheme: 'mongodb',
      hosts: ['127.0.0.1:1'],
      tls: { enabled: false },
      options: { serverSelectionTimeoutMS: '1500', directConnection: 'true' },
    };
    let caught: unknown;
    try {
      const s = await openMongoSession(profile, null, { ephemeral: true });
      await s.close();
    } catch (err) {
      caught = err;
    }
    const mapped = mapMongoError(caught);
    expect(['CONNECTION_REFUSED', 'TIMEOUT']).toContain(mapped.code);
    expect(mapped.message.length).toBeGreaterThan(10);
  });
});
