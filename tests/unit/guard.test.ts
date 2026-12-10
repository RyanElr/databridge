import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { withGuard, type GuardDeps } from '@/server/http/guard';
import { ok } from '@/server/http/respond';
import { generateCsrfToken, tokensMatch } from '@/server/security/csrfToken';

const TOKEN = generateCsrfToken();
const SECRET = generateCsrfToken();
const COOKIE = `dbx_session_4999=${SECRET}`;
const deps: GuardDeps = { getToken: () => TOKEN, getSessionSecret: () => SECRET, port: 4999 };
const BASE = 'http://127.0.0.1:4999';

const getHandler = withGuard({}, () => ok({ pong: true }), deps);
const postHandler = withGuard(
  { body: z.object({ name: z.string().min(1) }).strict() },
  ({ body }) => ok({ hello: body.name }),
  deps,
);
const idemHandler = withGuard(
  { body: z.object({}).strict(), requireIdempotencyKey: true },
  ({ idempotencyKey }) => ok({ key: idempotencyKey }),
  deps,
);

/** Requête AVEC le cookie de session (sauf si `cookie` est fourni explicitement, même vide). */
function req(method: string, headers: Record<string, string>, body?: string, path = '/api/test'): Request {
  const h = 'cookie' in headers ? headers : { ...headers, cookie: COOKIE };
  if (h.cookie === '') delete (h as Record<string, string>).cookie;
  return new Request(`${BASE}${path}`, { method, headers: h, body });
}

const goodPost = (extra: Record<string, string> = {}, body = JSON.stringify({ name: 'x' })) =>
  req('POST', { host: '127.0.0.1:4999', 'content-type': 'application/json', 'x-dbx-token': TOKEN, ...extra }, body);

async function json(res: Response) {
  return (await res.json()) as { ok: boolean; data?: unknown; error?: { code: string; message: string } };
}

describe('withGuard : Host', () => {
  it('accepte les hôtes de bouclage sur le bon port', async () => {
    for (const host of ['127.0.0.1:4999', 'localhost:4999', '[::1]:4999', 'LOCALHOST:4999']) {
      const res = await getHandler(req('GET', { host }));
      expect(res.status, host).toBe(200);
    }
  });

  it('rejette un Host étranger (DNS rebinding) avec 421', async () => {
    for (const host of ['evil.example.com', 'evil.example.com:4999', '127.0.0.1:80', '127.0.0.1', '0.0.0.0:4999', '']) {
      const res = await getHandler(req('GET', host ? { host } : {}));
      expect(res.status, host).toBe(421);
      expect((await json(res)).error?.code).toBe('FORBIDDEN_HOST');
    }
  });

  it('rejette un Host étranger même avec un jeton valide', async () => {
    const res = await postHandler(goodPost({ host: 'attacker.test:4999' }));
    expect(res.status).toBe(421);
  });
});

describe('withGuard : Origin et Sec-Fetch-Site', () => {
  it('rejette une Origin étrangère', async () => {
    for (const origin of ['http://evil.example.com', 'http://localhost:4999', 'https://127.0.0.1:4999', 'null']) {
      const res = await postHandler(goodPost({ origin }));
      expect(res.status, origin).toBe(403);
      expect((await json(res)).error?.code).toBe('FORBIDDEN_ORIGIN');
    }
  });

  it('accepte l’Origin locale identique au Host', async () => {
    const res = await postHandler(goodPost({ origin: 'http://127.0.0.1:4999' }));
    expect(res.status).toBe(200);
  });

  it('rejette Sec-Fetch-Site cross-site et same-site, accepte same-origin et none', async () => {
    for (const site of ['cross-site', 'same-site']) {
      const res = await getHandler(req('GET', { host: '127.0.0.1:4999', 'sec-fetch-site': site }));
      expect(res.status, site).toBe(403);
    }
    for (const site of ['same-origin', 'none']) {
      const res = await getHandler(req('GET', { host: '127.0.0.1:4999', 'sec-fetch-site': site }));
      expect(res.status, site).toBe(200);
    }
  });
});

describe('withGuard : jeton X-DBX-Token', () => {
  it('rejette un POST sans jeton', async () => {
    const res = await postHandler(
      req('POST', { host: '127.0.0.1:4999', 'content-type': 'application/json' }, JSON.stringify({ name: 'x' })),
    );
    expect(res.status).toBe(403);
    expect((await json(res)).error?.code).toBe('INVALID_TOKEN');
  });

  it('rejette un POST avec un jeton faux, tronqué ou rallongé', async () => {
    for (const bad of ['faux', TOKEN.slice(0, -1), `${TOKEN}x`, TOKEN.toUpperCase() === TOKEN ? 'x' : TOKEN.toUpperCase()]) {
      const res = await postHandler(goodPost({ 'x-dbx-token': bad }));
      expect(res.status).toBe(403);
    }
  });

  it('accepte un POST avec le bon jeton', async () => {
    const res = await postHandler(goodPost());
    expect(res.status).toBe(200);
    expect((await json(res)).data).toEqual({ hello: 'x' });
  });

  it('tokensMatch compare correctement', () => {
    expect(tokensMatch(TOKEN, TOKEN)).toBe(true);
    expect(tokensMatch('', TOKEN)).toBe(false);
    expect(tokensMatch(null, TOKEN)).toBe(false);
    expect(tokensMatch(TOKEN, '')).toBe(false);
  });

  it('GET n’exige pas le jeton par défaut, mais l’exige si demandé', async () => {
    const strict = withGuard({ requireTokenOnGet: true }, () => ok(1), deps);
    expect((await strict(req('GET', { host: '127.0.0.1:4999' }))).status).toBe(403);
    expect((await strict(req('GET', { host: '127.0.0.1:4999', 'x-dbx-token': TOKEN }))).status).toBe(200);
  });
});

describe('withGuard : Content-Type et corps', () => {
  it('rejette un POST sans Content-Type JSON (415)', async () => {
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', '']) {
      const headers: Record<string, string> = { host: '127.0.0.1:4999', 'x-dbx-token': TOKEN };
      if (ct) headers['content-type'] = ct;
      const res = await postHandler(req('POST', headers, JSON.stringify({ name: 'x' })));
      expect(res.status, ct).toBe(415);
    }
  });

  it('accepte application/json avec charset', async () => {
    const res = await postHandler(goodPost({ 'content-type': 'application/json; charset=utf-8' }));
    expect(res.status).toBe(200);
  });

  it('JSON invalide -> 400, schéma invalide -> 422 sans écho de la valeur', async () => {
    const bad = await postHandler(goodPost({}, '{"name":'));
    expect(bad.status).toBe(400);
    const invalid = await postHandler(goodPost({}, JSON.stringify({ name: 'x', password: 'S3cret!' })));
    expect(invalid.status).toBe(422);
    const text = await invalid.text();
    expect(text).not.toContain('S3cret!');
  });

  it('corps trop volumineux -> 413', async () => {
    const big = withGuard({ body: z.object({ s: z.string() }), maxBodyBytes: 100 }, () => ok(1), deps);
    const res = await big(goodPost({}, JSON.stringify({ s: 'a'.repeat(500) })));
    expect(res.status).toBe(413);
  });

  it('Idempotency-Key exigée -> 428 si absente, 400 si invalide', async () => {
    const base = { host: '127.0.0.1:4999', 'content-type': 'application/json', 'x-dbx-token': TOKEN };
    expect((await idemHandler(req('POST', base, '{}'))).status).toBe(428);
    expect((await idemHandler(req('POST', { ...base, 'idempotency-key': 'x y' }, '{}'))).status).toBe(400);
    const res = await idemHandler(req('POST', { ...base, 'idempotency-key': 'abcdef12-3456' }, '{}'));
    expect(res.status).toBe(200);
    expect((await json(res)).data).toEqual({ key: 'abcdef12-3456' });
  });
});

describe('withGuard : réponses', () => {
  it('ajoute no-store et retire tout en-tête CORS', async () => {
    const leaky = withGuard(
      {},
      () => new Response('{}', { headers: { 'Access-Control-Allow-Origin': '*', 'content-type': 'application/json' } }),
      deps,
    );
    const res = await leaky(req('GET', { host: '127.0.0.1:4999' }));
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('une erreur inattendue renvoie 500 générique, sans pile ni secret', async () => {
    const boom = withGuard(
      {},
      () => {
        throw new Error('connexion mongodb://admin:Sup3rS3cret@db.example.com échouée');
      },
      deps,
    );
    const errSpy = console.error;
    console.error = () => {};
    try {
      const res = await boom(req('GET', { host: '127.0.0.1:4999' }));
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toContain('Sup3rS3cret');
      expect(text).not.toContain('at ');
      expect(JSON.parse(text).error.code).toBe('INTERNAL');
    } finally {
      console.error = errSpy;
    }
  });
});

describe('withGuard : cookie de session de lancement', () => {
  it('401 sans cookie, avec un cookie faux, d’un autre port ou d’un autre nom, même avec le bon jeton', async () => {
    for (const cookie of ['', 'dbx_session_4999=faux', `dbx_session_4477=${SECRET}`, `dbx_session=${SECRET}`, `x=${SECRET}`, `dbx_session_4999=${SECRET}x`]) {
      const get = await getHandler(req('GET', { host: '127.0.0.1:4999', cookie }));
      expect(get.status, cookie).toBe(401);
      const body = await json(get);
      expect(body.error?.code).toBe('UNAUTHENTICATED');
      expect(JSON.stringify(body)).not.toContain(TOKEN);
      expect(JSON.stringify(body)).not.toContain(SECRET);
      const post = await postHandler(goodPost({ cookie }));
      expect(post.status, cookie).toBe(401);
    }
  });

  it('accepte le cookie parmi d’autres cookies', async () => {
    const res = await getHandler(req('GET', { host: '127.0.0.1:4999', cookie: `theme=dark; ${COOKIE}; other=1` }));
    expect(res.status).toBe(200);
  });

  it('le Host reste contrôlé avant le cookie (421)', async () => {
    const res = await getHandler(req('GET', { host: 'evil.test:4999', cookie: '' }));
    expect(res.status).toBe(421);
  });

  it('allowAnonymous : la requête passe, le handler sait qu’elle n’est pas authentifiée', async () => {
    const h = withGuard({ allowAnonymous: true }, ({ authenticated }) => ok({ authenticated }), deps);
    expect((await json(await h(req('GET', { host: '127.0.0.1:4999', cookie: '' })))).data).toEqual({ authenticated: false });
    expect((await json(await h(req('GET', { host: '127.0.0.1:4999' })))).data).toEqual({ authenticated: true });
  });
});
