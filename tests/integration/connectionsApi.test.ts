import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as collectionsRoute from '@/app/api/connections/[id]/databases/[db]/collections/route';
import * as databasesRoute from '@/app/api/connections/[id]/databases/route';
import * as idRoute from '@/app/api/connections/[id]/route';
import * as secretRoute from '@/app/api/connections/[id]/secret/route';
import * as idTestRoute from '@/app/api/connections/[id]/test/route';
import * as listRoute from '@/app/api/connections/route';
import * as draftTestRoute from '@/app/api/connections/test/route';
import { resetClientPoolForTests } from '@/server/engines/mongodb/clientPool';
import { getListenPort } from '@/server/http/localOrigin';
import { getRuntime, resetRuntimeForTests } from '@/server/runtime';
import { createSecretManager, SessionSecretStore, setSecretManagerForTests, type SecretStore } from '@/server/secrets';
import { secretVariants } from '@/server/security/redact';
import type { ConnectionProfileDTO } from '@/server/types';
import { randomTestDbName, dropTestDb } from '../helpers/randomDb';
import { createTestUser, seedTestDatabase, startReplSet, type TestReplSet } from '../helpers/replsets';
import { sessionCookie } from '../helpers/session';

const PWD = `p@ss:w/rd%#?&"'\\ é`;
const USER = 'dbx_api_user';

/** Faux coffre « système » : en mémoire, jamais le vrai trousseau. */
function fakeKeyring(): SecretStore {
  const backing = new SessionSecretStore();
  return {
    kind: 'keyring',
    get: (a) => backing.get(a),
    set: (a, v) => backing.set(a, v),
    delete: (a) => backing.delete(a),
  };
}

let rs: TestReplSet;
let db: string;
let keyring: SecretStore;
let session: SessionSecretStore;
let logs: string[];

const HOST = () => `127.0.0.1:${getListenPort()}`;

function request(method: string, url: string, body?: unknown, extra: Record<string, string> = {}): Request {
  const headers: Record<string, string> = { host: HOST(), cookie: sessionCookie(), 'x-dbx-token': getRuntime().csrfToken, ...extra };
  if (method !== 'GET') headers['content-type'] = 'application/json';
  return new Request(`http://${HOST()}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) });

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
}

const bodies: string[] = [];
async function read<T>(res: Response): Promise<{ status: number; json: Envelope<T>; text: string }> {
  const text = await res.text();
  bodies.push(text);
  return { status: res.status, json: JSON.parse(text) as Envelope<T>, text };
}

function expectNoSecret(text: string, label: string): void {
  for (const v of secretVariants(PWD)) expect(text.includes(v), `${label} : variante « ${v} » trouvée`).toBe(false);
}

function fieldsDraft(extra: Record<string, unknown> = {}) {
  return {
    mode: 'fields',
    name: 'Cluster de test',
    scheme: 'mongodb',
    hosts: [`127.0.0.1:${rs.port}`],
    username: USER,
    authSource: 'admin',
    tls: { enabled: false },
    options: { replicaSet: rs.setName },
    password: PWD,
    secretStorage: 'keyring',
    ...extra,
  };
}

beforeAll(async () => {
  rs = await startReplSet({ auth: true });
  db = randomTestDbName();
  await createTestUser(rs, {
    username: USER,
    password: PWD,
    roles: [
      { role: 'readWrite', db },
      { role: 'dbAdmin', db },
    ],
  });
  await seedTestDatabase(rs, db);
});

afterAll(async () => {
  await resetClientPoolForTests();
  setSecretManagerForTests(null);
  resetRuntimeForTests();
  if (rs) await dropTestDb(await rs.admin(), db).catch(() => {});
  await rs?.stop();
});

beforeEach(() => {
  keyring = fakeKeyring();
  session = new SessionSecretStore();
  setSecretManagerForTests(createSecretManager({ keyring, session }));
  logs = [];
  for (const m of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
});

describe('API connexions : cycle de vie complet', () => {
  it('crée, teste, explore, modifie puis supprime sans jamais exposer le mot de passe', async () => {
    // Création (mot de passe dans le faux coffre)
    const create = await read<ConnectionProfileDTO>(await listRoute.POST(request('POST', '/api/connections', fieldsDraft())));
    expect(create.status).toBe(201);
    const dto = create.json.data!;
    expect(dto.hasSecret).toBe(true);
    expect(dto.secretStorage).toBe('keyring');
    expect(dto).not.toHaveProperty('password');
    expect(dto.uriWithoutPassword).toBe(`mongodb://${USER}@127.0.0.1:${rs.port}/?authSource=admin&replicaSet=${rs.setName}`);
    expect(await keyring.get(dto.id)).toBe(PWD);
    expect(await session.get(dto.id)).toBeNull();
    const id = dto.id;

    // Liste et lecture
    const list = await read<ConnectionProfileDTO[]>(await listRoute.GET(request('GET', '/api/connections')));
    expect(list.json.data?.map((c) => c.id)).toEqual([id]);
    const one = await read<ConnectionProfileDTO>(await idRoute.GET(request('GET', `/api/connections/${id}`), ctx({ id })));
    expect(one.json.data?.hasSecret).toBe(true);

    // Test d'une connexion enregistrée, avec droits
    const test = await read<{ success: boolean; identity: { setName: string }; privileges: { status: string }[] }>(
      await idTestRoute.POST(request('POST', `/api/connections/${id}/test`, { db }), ctx({ id })),
    );
    expect(test.status).toBe(200);
    expect(test.json.data?.success).toBe(true);
    expect(test.json.data?.identity.setName).toBe(rs.setName);
    expect(test.json.data?.privileges.map((p) => p.status)).toEqual(['pass', 'pass']);
    expect(getRuntime().history().connections.get(id)?.lastIdentity?.setName).toBe(rs.setName);

    // Exploration
    const dbs = await read<{ name: string }[]>(await databasesRoute.GET(request('GET', `/api/connections/${id}/databases`), ctx({ id })));
    expect(dbs.status).toBe(200);
    expect(dbs.json.data?.map((d) => d.name)).toContain(db);
    const colls = await read<{ name: string; count: number | null }[]>(
      await collectionsRoute.GET(request('GET', `/api/connections/${id}/databases/${db}/collections`), ctx({ id, db })),
    );
    expect(colls.json.data?.map((c) => [c.name, c.count])).toEqual([
      ['clients', 3],
      ['commandes', 5],
      ['journal', 1],
      ['vue_clients', null],
    ]);
    const sys = await read(await collectionsRoute.GET(request('GET', `/api/connections/${id}/databases/admin/collections`), ctx({ id, db: 'admin' })));
    expect(sys.status).toBe(400);

    // Changement de stockage : coffre -> session -> aucun
    const toSession = await read<ConnectionProfileDTO>(
      await idRoute.PATCH(request('PATCH', `/api/connections/${id}`, { secretStorage: 'session' }), ctx({ id })),
    );
    expect(toSession.json.data?.secretStorage).toBe('session');
    expect(toSession.json.data?.hasSecret).toBe(true);
    expect(await keyring.get(id)).toBeNull();
    expect(await session.get(id)).toBe(PWD);

    const forgot = await read<ConnectionProfileDTO>(await secretRoute.DELETE(request('DELETE', `/api/connections/${id}/secret`), ctx({ id })));
    expect(forgot.json.data?.secretStorage).toBe('none');
    expect(forgot.json.data?.hasSecret).toBe(false);
    expect(await session.get(id)).toBeNull();

    // Sans mot de passe : échec de test lisible
    const noSecret = await read<{ success: boolean; error: { code: string } }>(
      await idTestRoute.POST(request('POST', `/api/connections/${id}/test`), ctx({ id })),
    );
    expect(noSecret.json.data?.success).toBe(false);
    expect(noSecret.json.data?.error.code).toBe('SECRET_REQUIRED');

    // Nouveau mot de passe (mauvais) puis le bon
    await secretRoute.PUT(request('PUT', `/api/connections/${id}/secret`, { password: `${PWD}x`, secretStorage: 'keyring' }), ctx({ id }));
    const bad = await read<{ success: boolean; error: { code: string; message: string } }>(
      await idTestRoute.POST(request('POST', `/api/connections/${id}/test`), ctx({ id })),
    );
    expect(bad.json.data?.success).toBe(false);
    expect(bad.json.data?.error.code).toBe('AUTH_FAILED');
    expect(bad.text.includes(`${PWD}x`)).toBe(false);

    const put = await read<ConnectionProfileDTO>(
      await secretRoute.PUT(request('PUT', `/api/connections/${id}/secret`, { password: PWD, secretStorage: 'keyring' }), ctx({ id })),
    );
    expect(put.json.data?.secretStorage).toBe('keyring');
    expect(put.json.data?.hasSecret).toBe(true);
    const good = await read<{ success: boolean }>(await idTestRoute.POST(request('POST', `/api/connections/${id}/test`), ctx({ id })));
    expect(good.json.data?.success).toBe(true);

    // Renommage
    const renamed = await read<ConnectionProfileDTO>(
      await idRoute.PATCH(request('PATCH', `/api/connections/${id}`, { name: 'Renommée' }), ctx({ id })),
    );
    expect(renamed.json.data?.name).toBe('Renommée');

    // Suppression : profil et secret seulement, la base MongoDB reste intacte
    const del = await read<{ deleted: boolean }>(await idRoute.DELETE(request('DELETE', `/api/connections/${id}`), ctx({ id })));
    expect(del.json.data?.deleted).toBe(true);
    expect(getRuntime().history().connections.get(id)).toBeNull();
    expect(await keyring.get(id)).toBeNull();
    const after = await (await rs.admin()).db(db).listCollections({}, { nameOnly: true }).toArray();
    expect(after.map((c) => c.name).sort()).toEqual(['clients', 'commandes', 'journal', 'system.views', 'vue_clients']);
    expect(await (await rs.admin()).db(db).collection('clients').countDocuments()).toBe(3);

    const gone = await read(await idRoute.GET(request('GET', `/api/connections/${id}`), ctx({ id })));
    expect(gone.status).toBe(404);
  });

  it('teste un brouillon (mode URI, mot de passe encodé) sans rien enregistrer', async () => {
    const uri = `mongodb://${USER}:${encodeURIComponent(PWD)}@127.0.0.1:${rs.port}/?replicaSet=${rs.setName}&authSource=admin`;
    const res = await read<{ success: boolean; serverInfo: { topology: string } }>(
      await draftTestRoute.POST(request('POST', '/api/connections/test', { mode: 'uri', uri })),
    );
    expect(res.status).toBe(200);
    expect(res.json.data?.success).toBe(true);
    expect(res.json.data?.serverInfo.topology).toBe('replicaSet');
    expect(getRuntime().history().connections.list()).toEqual([]);

    const wrong = await read<{ success: boolean; error: { code: string; message: string } }>(
      await draftTestRoute.POST(request('POST', '/api/connections/test', fieldsDraft({ password: 'faux-mot-de-passe' }))),
    );
    expect(wrong.json.data?.success).toBe(false);
    expect(wrong.json.data?.error.code).toBe('AUTH_FAILED');
    expect(wrong.json.data?.error.message).toMatch(/^Échec de l’authentification/);
  });

  it('crée un profil en mode URI (mot de passe non encodé) : URI enregistrée sans mot de passe', async () => {
    const uri = `mongodb://${USER}:${PWD}@127.0.0.1:${rs.port}/${db}?replicaSet=${rs.setName}&authSource=admin`;
    const res = await read<ConnectionProfileDTO>(
      await listRoute.POST(request('POST', '/api/connections', { mode: 'uri', name: 'Par URI', uri, secretStorage: 'session' })),
    );
    expect(res.status).toBe(201);
    expect(res.json.data?.mode).toBe('uri');
    expect(res.json.data?.secretStorage).toBe('session');
    expect(res.json.data?.uriWithoutPassword).toBe(`mongodb://${USER}@127.0.0.1:${rs.port}/?authSource=admin&replicaSet=${rs.setName}`);
    const id = res.json.data!.id;
    const t = await read<{ success: boolean }>(await idTestRoute.POST(request('POST', `/api/connections/${id}/test`), ctx({ id })));
    expect(t.json.data?.success).toBe(true);
    await idRoute.DELETE(request('DELETE', `/api/connections/${id}`), ctx({ id }));
  });

  it('coffre indisponible : repli en session et stockage effectif renvoyé', async () => {
    const fallbackSession = new SessionSecretStore();
    setSecretManagerForTests(createSecretManager({ keyring: null, session: fallbackSession }));
    const res = await read<ConnectionProfileDTO>(
      await listRoute.POST(request('POST', '/api/connections', fieldsDraft({ name: 'Repli' }))),
    );
    expect(res.json.data?.secretStorage).toBe('session');
    expect(res.json.data?.hasSecret).toBe(true);
    expect(getRuntime().secretStoreKind).toBe('session');
    const id = res.json.data!.id;
    expect(await fallbackSession.get(id)).toBe(PWD);
    await idRoute.DELETE(request('DELETE', `/api/connections/${id}`), ctx({ id }));
  });

  it('applique la protection commune (jeton, validation)', async () => {
    const noToken = await listRoute.POST(
      new Request(`http://${HOST()}/api/connections`, {
        method: 'POST',
        headers: { host: HOST(), cookie: sessionCookie(), 'content-type': 'application/json' },
        body: JSON.stringify(fieldsDraft()),
      }),
    );
    expect(noToken.status).toBe(403);
    const getNoToken = await listRoute.GET(new Request(`http://${HOST()}/api/connections`, { headers: { host: HOST(), cookie: sessionCookie() } }));
    expect(getNoToken.status).toBe(403);
    const invalid = await read(await listRoute.POST(request('POST', '/api/connections', { ...fieldsDraft(), hosts: [] })));
    expect(invalid.status).toBe(422);
    const insecure = await read(
      await listRoute.POST(
        request('POST', '/api/connections', {
          mode: 'uri',
          name: 'Non sûr',
          uri: `mongodb://127.0.0.1:${rs.port}/?tlsAllowInvalidCertificates=true`,
        }),
      ),
    );
    expect(insecure.status).toBe(400);
    expect(insecure.json.error?.code).toBe('INVALID_URI');
  });
});

describe('API connexions : nom unique et modification de l’adresse', () => {
  it('nom déjà pris : 409 CONNECTION_NAME_TAKEN (création et renommage), jamais 500', async () => {
    const first = await read<ConnectionProfileDTO>(await listRoute.POST(request('POST', '/api/connections', fieldsDraft({ name: 'Nom unique' }))));
    expect(first.status).toBe(201);
    const dup = await read(await listRoute.POST(request('POST', '/api/connections', fieldsDraft({ name: 'Nom unique' }))));
    expect(dup.status).toBe(409);
    expect(dup.json.error?.code).toBe('CONNECTION_NAME_TAKEN');
    expect(dup.json.error?.code).toBe('CONNECTION_NAME_TAKEN');
    expect(dup.json.error?.message).toBe('Une connexion porte déjà ce nom.');
    const other = await read<ConnectionProfileDTO>(await listRoute.POST(request('POST', '/api/connections', fieldsDraft({ name: 'Autre nom' }))));
    const rename = await read(await idRoute.PATCH(request('PATCH', `/api/connections/${other.json.data!.id}`, { name: 'Nom unique' }), ctx({ id: other.json.data!.id })));
    expect(rename.status).toBe(409);
    expect(rename.json.error?.code).toBe('CONNECTION_NAME_TAKEN');
    for (const id of [first.json.data!.id, other.json.data!.id]) await idRoute.DELETE(request('DELETE', `/api/connections/${id}`), ctx({ id }));
  });

  it('PATCH de l’adresse : mêmes validations qu’à la création, identité oubliée, secret conservé ou remplacé', async () => {
    const created = await read<ConnectionProfileDTO>(await listRoute.POST(request('POST', '/api/connections', fieldsDraft({ name: 'Adresse modifiable' }))));
    const id = created.json.data!.id;
    const patch = async (body: unknown) => read<ConnectionProfileDTO & { passwordCleared?: boolean }>(await idRoute.PATCH(request('PATCH', `/api/connections/${id}`, body), ctx({ id })));

    // Test réussi : identité enregistrée.
    const tested = await read(await idTestRoute.POST(request('POST', `/api/connections/${id}/test`, {}), ctx({ id })));
    expect(tested.status).toBe(200);
    const afterTest = getRuntime().history().connections.get(id)!;
    expect(afterTest.lastIdentity).toBeDefined();
    expect(afterTest.lastTestedAt).toBeDefined();

    // Forme historique inchangée.
    const renamed = await patch({ name: 'Adresse modifiable 2' });
    expect(renamed.status).toBe(200);
    expect(renamed.json.data?.name).toBe('Adresse modifiable 2');
    expect(getRuntime().history().connections.get(id)?.lastIdentity).toBeDefined();

    // Validations de la création.
    expect((await patch({ mode: 'fields', scheme: 'mongodb', hosts: [], tls: { enabled: false } })).status).toBe(422);
    const insecure = await patch({ mode: 'uri', uri: `mongodb://127.0.0.1:${rs.port}/?tlsAllowInvalidCertificates=true` });
    expect(insecure.status).toBe(400);
    expect(insecure.json.error?.code).toBe('INVALID_URI');
    expect((await patch({ mode: 'uri', uri: 'http://x' })).status).toBe(422);
    expect((await patch({ mode: 'fields', scheme: 'mongodb', hosts: ['h:1'], tls: { enabled: false }, password: 'x' })).status).toBe(422);
    expect((await patch({ unknown: 1 })).status).toBe(422);

    // PLAIN sans TLS vers un hôte distant : refusé (création, PATCH, test de brouillon).
    const plain = { mode: 'fields', scheme: 'mongodb', hosts: ['db.example.com:27017'], username: 'u', authMechanism: 'PLAIN', tls: { enabled: false } };
    const plainPatch = await patch(plain);
    expect(plainPatch.status).toBe(400);
    expect(plainPatch.json.error?.code).toBe('INSECURE_AUTH');
    const plainCreate = await read(await listRoute.POST(request('POST', '/api/connections', { ...plain, name: 'PLAIN' })));
    expect(plainCreate.status).toBe(400);
    const plainTest = await read<{ success: boolean; error?: { code: string } }>(await draftTestRoute.POST(request('POST', '/api/connections/test', plain)));
    expect(plainTest.status).toBe(200);
    expect(plainTest.json.data).toMatchObject({ success: false, error: { code: 'INSECURE_AUTH' } });

    // Nouvelle adresse (autres hôtes) sans mot de passe ni keepPassword : le secret est OUBLIÉ et la réponse le dit.
    const movedUri = `mongodb://${USER}@localhost:${rs.port}/?authSource=admin&replicaSet=${rs.setName}`;
    const forgotten = await patch({ mode: 'uri', uri: movedUri });
    expect(forgotten.status).toBe(200);
    expect(forgotten.json.data).toMatchObject({ hasSecret: false, secretStorage: 'none', passwordCleared: true });
    expect(await keyring.get(id)).toBeNull();
    expect(await session.get(id)).toBeNull();
    // Retour à l'adresse d'origine avec le mot de passe, puis nouvelle adresse avec keepPassword : conservé.
    expect((await patch(fieldsDraft({ name: undefined }))).json.data?.hasSecret).toBe(true);
    const moved = await patch({ mode: 'uri', uri: movedUri, keepPassword: true });
    expect(moved.status).toBe(200);
    expect(moved.json.data?.passwordCleared).toBe(false);
    expect(moved.json.data?.mode).toBe('uri');
    expect(moved.json.data?.hosts).toEqual([`localhost:${rs.port}`]);
    expect(moved.json.data?.name).toBe('Adresse modifiable 2');
    expect(moved.json.data?.hasSecret).toBe(true);
    expect(moved.json.data?.lastIdentity).toBeUndefined();
    expect(moved.json.data?.lastTestedAt).toBeUndefined();
    const stored = getRuntime().history().connections.get(id)!;
    expect(stored.lastIdentity).toBeUndefined();
    expect(stored.lastTestedAt).toBeUndefined();
    expect(stored.uriWithoutPassword).toBe(`mongodb://${USER}@localhost:${rs.port}/?authSource=admin&replicaSet=${rs.setName}`);
    const retest = await read<{ success: boolean }>(await idTestRoute.POST(request('POST', `/api/connections/${id}/test`, {}), ctx({ id })));
    expect(retest.json.data?.success).toBe(true);

    // Champs séparés avec nouveau mot de passe (stockage session) : remplacé, aucune copie ailleurs.
    const withPwd = await patch(fieldsDraft({ name: undefined, secretStorage: 'session' }));
    expect(withPwd.status).toBe(200);
    expect(withPwd.json.data?.secretStorage).toBe('session');
    expect(await session.get(id)).toBe(PWD);
    expect(await keyring.get(id)).toBeNull();

    // Plus d'utilisateur : le secret est oublié.
    const anon = await patch({ mode: 'fields', scheme: 'mongodb', hosts: [`127.0.0.1:${rs.port}`], tls: { enabled: false } });
    expect(anon.status).toBe(200);
    expect(anon.json.data?.secretStorage).toBe('none');
    expect(anon.json.data?.hasSecret).toBe(false);
    expect(await session.get(id)).toBeNull();
    for (const b of bodies) expectNoSecret(b, 'réponse');
    await idRoute.DELETE(request('DELETE', `/api/connections/${id}`), ctx({ id }));
  });
});

describe('aucune fuite du mot de passe', () => {
  it('ni dans les réponses API, ni dans les journaux, ni dans les fichiers de données (SQLite)', () => {
    expect(bodies.length).toBeGreaterThan(10);
    for (const b of bodies) expectNoSecret(b, 'réponse API');
    for (const l of logs) expectNoSecret(l, 'journal');

    // Tous les fichiers du dossier de données isolé : history.db, -wal, -shm…
    getRuntime().history().db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const dir = process.env.DATABRIDGE_DATA_DIR as string;
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else files.push(p);
      }
    };
    walk(dir);
    expect(files.some((f) => f.endsWith('history.db'))).toBe(true);
    for (const f of files) {
      const buf = fs.readFileSync(f);
      for (const v of secretVariants(PWD)) {
        expect(buf.includes(Buffer.from(v, 'utf8')), `${path.basename(f)} contient « ${v} »`).toBe(false);
      }
    }
  });
});
