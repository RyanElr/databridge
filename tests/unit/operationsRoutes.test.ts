import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import * as cancelRoute from '@/app/api/operations/[id]/cancel/route';
import * as eventsRoute from '@/app/api/operations/[id]/events/route';
import * as logsRoute from '@/app/api/operations/[id]/logs/route';
import * as detailRoute from '@/app/api/operations/[id]/route';
import * as listRoute from '@/app/api/operations/route';
import { operationEventsResponse } from '@/app/api/operations/_lib/service';
import { SseParser } from '@/lib/client/useOperationEvents';
import { getListenPort } from '@/server/http/localOrigin';
import type { RunHandle } from '@/server/operations/registry';
import { getRuntime, resetRuntimeForTests } from '@/server/runtime';
import type { OperationEvent } from '@/server/types';
import { sessionCookie } from '../helpers/session';

/**
 * Routes « operations » et flux SSE, avec des opérations contrôlées (sans MongoDB) :
 * snapshot initial, direct, reprise par Last-Event-ID, fermeture en fin d'opération et à la
 * déconnexion du client, journaux paginés, annulation, filtres et pagination.
 */

const HOST = () => `127.0.0.1:${getListenPort()}`;

function request(method: string, url: string, extra: Record<string, string> = {}, token = true): Request {
  const headers: Record<string, string> = { host: HOST(), cookie: sessionCookie(), ...extra };
  if (token) headers['x-dbx-token'] = getRuntime().csrfToken;
  if (method !== 'GET') headers['content-type'] = 'application/json';
  return new Request(`http://${HOST()}${url}`, { method, headers, body: method === 'GET' ? undefined : '{}' });
}

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Lit un flux SSE jusqu'à sa fermeture (ou `stopWhen`), avec un délai maximal. */
async function readSse(
  res: Response,
  opts: { stopWhen?: (e: OperationEvent, all: OperationEvent[]) => boolean; timeoutMs?: number } = {},
): Promise<{ events: OperationEvent[]; ids: (string | undefined)[]; closed: boolean }> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const parser = new SseParser();
  const events: OperationEvent[] = [];
  const ids: (string | undefined)[] = [];
  let closed = false;
  const deadline = Date.now() + (opts.timeoutMs ?? 5000);
  outer: for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const r = await Promise.race([reader.read(), tick(remaining).then(() => 'timeout' as const)]);
    if (r === 'timeout') break;
    if (r.done) {
      closed = true;
      break;
    }
    for (const msg of parser.push(r.value)) {
      const e = JSON.parse(msg.data) as OperationEvent;
      events.push(e);
      ids.push(msg.id);
      if (opts.stopWhen?.(e, events)) {
        await reader.cancel().catch(() => {});
        break outer;
      }
    }
  }
  if (!closed) await reader.cancel().catch(() => {});
  return { events, ids, closed };
}

let n = 0;
function startOp(run: (h: RunHandle) => Promise<void>, type: 'backup' | 'compare' | 'migration' = 'backup') {
  n += 1;
  return getRuntime().registry().submit({
    type,
    idempotencyKey: `op-test-key-${String(n).padStart(6, '0')}`,
    locks: [],
    run,
  });
}

beforeEach(() => {
  resetRuntimeForTests();
});

afterAll(() => {
  resetRuntimeForTests();
});

describe('GET /api/operations/[id]/events (SSE)', () => {
  it('exige le jeton, répond 404 pour une opération inconnue', async () => {
    const op = startOp(async () => {});
    const noToken = await eventsRoute.GET(request('GET', `/api/operations/${op.opId}/events`, {}, false), ctx({ id: op.opId }));
    expect(noToken.status).toBe(403);
    const missing = await eventsRoute.GET(request('GET', '/api/operations/unknown-op-00000/events'), ctx({ id: 'unknown-op-00000' }));
    expect(missing.status).toBe(404);
  });

  it('snapshot initial, événements en direct, statut final puis fermeture ; en-têtes SSE', async () => {
    const gate = deferred();
    const op = startOp(async (h) => {
      h.setPhase('work');
      h.publish({ type: 'phase', phase: 'work', index: 0, total: 1 });
      await gate.promise;
      h.publish({ type: 'log', level: 'info', source: 'app', message: 'halfway' });
    });
    await tick();
    const res = await eventsRoute.GET(request('GET', `/api/operations/${op.opId}/events`), ctx({ id: op.opId }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-store, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    const reading = readSse(res);
    await tick(20);
    gate.resolve();
    const { events, ids, closed } = await reading;
    expect(closed).toBe(true);
    expect(events[0]?.type).toBe('snapshot');
    expect(events.map((e) => e.type)).toEqual(['snapshot', 'log', 'status']);
    const last = events[events.length - 1];
    expect(last?.type === 'status' && last.status).toBe('succeeded');
    // Les identifiants SSE sont les `seq` du bus (reprise possible).
    expect(ids[1]).toBe(String(events[1]?.seq));
  });

  it('reprise par Last-Event-ID : seuls les événements manqués sont rejoués, sans snapshot', async () => {
    const gate = deferred();
    const op = startOp(async (h) => {
      for (let i = 0; i < 5; i++) h.publish({ type: 'log', level: 'info', source: 'app', message: `line ${i}` });
      await gate.promise;
      h.publish({ type: 'log', level: 'info', source: 'app', message: 'after gate' });
    });
    await tick();
    const bus = getRuntime().bus;
    const all = bus.eventsSince(op.opId, 0).events;
    const third = all.find((e) => e.type === 'log' && e.message === 'line 2') as OperationEvent;
    const res = await eventsRoute.GET(
      request('GET', `/api/operations/${op.opId}/events`, { 'last-event-id': String(third.seq) }),
      ctx({ id: op.opId }),
    );
    const reading = readSse(res);
    await tick(20);
    gate.resolve();
    const { events, closed } = await reading;
    expect(closed).toBe(true);
    expect(events.some((e) => e.type === 'snapshot')).toBe(false);
    const logs = events.filter((e) => e.type === 'log').map((e) => (e as { message: string }).message);
    expect(logs).toEqual(['line 3', 'line 4', 'after gate']);
    expect(events.every((e) => e.seq > third.seq)).toBe(true);

    // Opération terminée : reprise après le dernier événement connu -> rejoue le reste et ferme.
    const resumed = await readSse(
      await eventsRoute.GET(request('GET', `/api/operations/${op.opId}/events`, { 'last-event-id': String(third.seq) }), ctx({ id: op.opId })),
    );
    expect(resumed.closed).toBe(true);
    expect(resumed.events.filter((e) => e.type === 'log').length).toBe(3);
    // Sans Last-Event-ID, une opération terminée renvoie un snapshot terminal puis ferme.
    const fresh = await readSse(await eventsRoute.GET(request('GET', `/api/operations/${op.opId}/events`), ctx({ id: op.opId })));
    expect(fresh.closed).toBe(true);
    expect(fresh.events).toHaveLength(1);
    expect(fresh.events[0]?.type === 'snapshot' && fresh.events[0].operation.status).toBe('succeeded');
  });

  it('heartbeat sans id, et désabonnement à la déconnexion du client', async () => {
    const gate = deferred();
    const op = startOp(() => gate.promise);
    await tick();
    const ac = new AbortController();
    const req = new Request(`http://${HOST()}/api/operations/${op.opId}/events`, {
      headers: { host: HOST(), cookie: sessionCookie(), 'x-dbx-token': getRuntime().csrfToken },
      signal: ac.signal,
    });
    const res = operationEventsResponse(req, op.opId, 30);
    const got = await readSse(res, { stopWhen: (_e, all) => all.filter((x) => x.type === 'heartbeat').length >= 2, timeoutMs: 2000 });
    const hbIndex = got.events.findIndex((e) => e.type === 'heartbeat');
    expect(hbIndex).toBeGreaterThan(0);
    // Le heartbeat n'a pas de ligne `id:` : l'identifiant courant du client ne bouge pas.
    expect(got.ids[hbIndex]).toBe(got.ids[hbIndex - 1]);
    expect(got.events[hbIndex]?.seq).toBe(got.events[hbIndex - 1]?.seq);
    await tick(10);
    expect(getRuntime().bus.subscriberCount(op.opId)).toBe(0); // cancel() du flux -> désabonné

    // Déconnexion signalée par la requête (abort) sans lecture du flux.
    const ac2 = new AbortController();
    const req2 = new Request(`http://${HOST()}/api/operations/${op.opId}/events`, { headers: { host: HOST(), cookie: sessionCookie() }, signal: ac2.signal });
    operationEventsResponse(req2, op.opId, 0);
    expect(getRuntime().bus.subscriberCount(op.opId)).toBe(1);
    ac2.abort();
    expect(getRuntime().bus.subscriberCount(op.opId)).toBe(0);
    ac.abort();
    gate.resolve();
  });
});

describe('liste, détail, journaux et annulation', () => {
  it('liste filtrable et paginée, total exact', async () => {
    const ops = [startOp(async () => {}, 'backup'), startOp(async () => {}, 'compare'), startOp(async () => {}, 'compare')];
    for (const o of ops) await getRuntime().registry().whenSettled(o.opId);
    const all = await listRoute.GET(request('GET', '/api/operations'));
    const body = (await all.json()) as { data: { items: { id: string }[]; total: number } };
    const count = (getRuntime().history().db.prepare('SELECT COUNT(*) AS n FROM operations').get() as { n: number }).n;
    expect(body.data.total).toBe(count);
    expect(count).toBeGreaterThanOrEqual(3);
    const page = await listRoute.GET(request('GET', '/api/operations?type=compare&status=succeeded&limit=1&offset=1'));
    const pb = (await page.json()) as { data: { items: { id: string; type: string }[]; total: number; limit: number; offset: number } };
    expect(pb.data.total).toBe(2);
    expect(pb.data.items).toHaveLength(1);
    expect(pb.data.items[0]?.type).toBe('compare');
    expect(pb.data.limit).toBe(1);
    const bad = await listRoute.GET(request('GET', '/api/operations?type=nope'));
    expect(bad.status).toBe(400);
    const noToken = await listRoute.GET(request('GET', '/api/operations', {}, false));
    expect(noToken.status).toBe(403);
  });

  it('détail : 404 inconnu ; journaux paginés par curseur', async () => {
    const op = startOp(async (h) => {
      for (let i = 0; i < 5; i++) getRuntime().history().logs.append(h.opId, i === 4 ? 'warn' : 'info', 'app', `log ${i}`);
    });
    await getRuntime().registry().whenSettled(op.opId);
    const d = await detailRoute.GET(request('GET', `/api/operations/${op.opId}`), ctx({ id: op.opId }));
    const db = (await d.json()) as { data: { operation: { status: string }; logCount: number; report: unknown; backup: unknown } };
    expect(db.data.operation.status).toBe('succeeded');
    expect(db.data.logCount).toBe(5);
    expect(db.data.report).toBeNull();
    expect(db.data.backup).toBeNull();
    const missing = await detailRoute.GET(request('GET', '/api/operations/zzzzzzzzzzzz'), ctx({ id: 'zzzzzzzzzzzz' }));
    expect(missing.status).toBe(404);

    const p1 = (await (await logsRoute.GET(request('GET', `/api/operations/${op.opId}/logs?limit=2`), ctx({ id: op.opId }))).json()) as {
      data: { items: { id: number; message: string }[]; nextAfterId: number; hasMore: boolean };
    };
    expect(p1.data.items.map((l) => l.message)).toEqual(['log 0', 'log 1']);
    expect(p1.data.hasMore).toBe(true);
    const p2 = (await (
      await logsRoute.GET(request('GET', `/api/operations/${op.opId}/logs?limit=10&afterId=${p1.data.nextAfterId}`), ctx({ id: op.opId }))
    ).json()) as { data: { items: { message: string }[]; hasMore: boolean } };
    expect(p2.data.items.map((l) => l.message)).toEqual(['log 2', 'log 3', 'log 4']);
    expect(p2.data.hasMore).toBe(false);
    const warn = (await (await logsRoute.GET(request('GET', `/api/operations/${op.opId}/logs?level=warn`), ctx({ id: op.opId }))).json()) as {
      data: { items: { message: string }[] };
    };
    expect(warn.data.items.map((l) => l.message)).toEqual(['log 4']);
  });

  it('annulation : cancelling puis cancelled ; 409 si déjà terminée ; jeton exigé', async () => {
    const op = startOp(async (h) => {
      while (!h.signal.aborted) await tick(5);
      h.throwIfCancelled();
    });
    await tick();
    const noToken = await cancelRoute.POST(request('POST', `/api/operations/${op.opId}/cancel`, {}, false), ctx({ id: op.opId }));
    expect(noToken.status).toBe(403);
    const res = await cancelRoute.POST(request('POST', `/api/operations/${op.opId}/cancel`), ctx({ id: op.opId }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { operation: { status: string } } };
    expect(body.data.operation.status).toBe('cancelling');
    const final = await getRuntime().registry().whenSettled(op.opId);
    expect(final?.status).toBe('cancelled');
    expect(getRuntime().history().operations.get(op.opId)?.status).toBe('cancelled');
    const again = await cancelRoute.POST(request('POST', `/api/operations/${op.opId}/cancel`), ctx({ id: op.opId }));
    expect(again.status).toBe(409);
  });
});
