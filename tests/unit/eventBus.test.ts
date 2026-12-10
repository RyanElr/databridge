import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus, formatSse, parseLastEventId } from '@/server/operations/eventBus';
import { emptyProgress } from '@/server/operations/progress';
import type { Operation, OperationEvent } from '@/server/types';
import { SseParser } from '@/lib/client/useOperationEvents';

const op: Operation = {
  id: 'op-1',
  type: 'backup',
  status: 'running',
  phase: 'dump',
  destState: 'not_applicable',
  idempotencyKey: 'key-00000001',
  createdAt: '2026-12-10T00:00:00.000Z',
};

function log(bus: EventBus, i: number) {
  return bus.publish('op-1', { type: 'log', level: 'info', source: 'app', message: `ligne ${i}` });
}

afterEach(() => vi.useRealTimers());

describe('eventBus', () => {
  it('attribue des seq croissants à partir de 1', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    expect([log(bus, 1).seq, log(bus, 2).seq, log(bus, 3).seq]).toEqual([1, 2, 3]);
    expect(bus.lastSeq('op-1')).toBe(3);
  });

  it('reprise : rejoue uniquement les événements après Last-Event-ID', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    for (let i = 1; i <= 10; i++) log(bus, i);
    const got: OperationEvent[] = [];
    const sub = bus.subscribe('op-1', (e) => got.push(e), { lastSeq: 7 });
    expect(sub.gap).toBe(false);
    expect(sub.replayed).toBe(3);
    expect(got.map((e) => e.seq)).toEqual([8, 9, 10]);
    log(bus, 11);
    expect(got.map((e) => e.seq)).toEqual([8, 9, 10, 11]);
    sub.unsubscribe();
    log(bus, 12);
    expect(got).toHaveLength(4);
  });

  it('tampon limité à 500 : un trou déclenche un snapshot', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    for (let i = 1; i <= 600; i++) log(bus, i);
    expect(bus.eventsSince('op-1', 0).events).toHaveLength(500);
    expect(bus.eventsSince('op-1', 0).events[0]?.seq).toBe(101);
    expect(bus.eventsSince('op-1', 50).gap).toBe(true);
    expect(bus.eventsSince('op-1', 100).gap).toBe(false);

    const got: OperationEvent[] = [];
    const sub = bus.subscribe('op-1', (e) => got.push(e), {
      lastSeq: 50,
      snapshot: () => ({ operation: op, progress: emptyProgress() }),
    });
    expect(sub.gap).toBe(true);
    expect(sub.snapshotSent).toBe(true);
    expect(got).toHaveLength(1);
    expect(got[0]?.type).toBe('snapshot');
    expect(got[0]?.seq).toBe(600);
  });

  it('première connexion : snapshot si disponible, sinon tout le tampon', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    for (let i = 1; i <= 3; i++) log(bus, i);
    const a: OperationEvent[] = [];
    bus.subscribe('op-1', (e) => a.push(e), { snapshot: () => ({ operation: op, progress: emptyProgress() }) });
    expect(a.map((e) => e.type)).toEqual(['snapshot']);
    const b: OperationEvent[] = [];
    bus.subscribe('op-1', (e) => b.push(e));
    expect(b.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it('Last-Event-ID incohérent (supérieur au dernier seq) : traité comme une première connexion', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    log(bus, 1);
    const got: OperationEvent[] = [];
    bus.subscribe('op-1', (e) => got.push(e), { lastSeq: 999 });
    expect(got.map((e) => e.seq)).toEqual([1]);
  });

  it('heartbeat toutes les 15 s, sans faire avancer seq', () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    log(bus, 1);
    const got: OperationEvent[] = [];
    const sub = bus.subscribe('op-1', (e) => got.push(e), { lastSeq: 1 });
    vi.advanceTimersByTime(15_000);
    vi.advanceTimersByTime(15_000);
    expect(got.filter((e) => e.type === 'heartbeat')).toHaveLength(2);
    expect(got.every((e) => e.seq === 1)).toBe(true);
    expect(bus.lastSeq('op-1')).toBe(1);
    sub.unsubscribe();
    vi.advanceTimersByTime(30_000);
    expect(got.filter((e) => e.type === 'heartbeat')).toHaveLength(2);
    bus.dispose();
  });

  it('close prévient les abonnés et garde le tampon pour la reprise', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    log(bus, 1);
    let closed = false;
    bus.subscribe('op-1', () => {}, { lastSeq: 1, onClose: () => (closed = true) });
    bus.close('op-1');
    expect(closed).toBe(true);
    expect(bus.subscriberCount('op-1')).toBe(0);
    expect(bus.eventsSince('op-1', 0).events).toHaveLength(1);
  });

  it('un abonné défaillant ne bloque pas les autres', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    const got: number[] = [];
    bus.subscribe('op-1', () => {
      throw new Error('boom');
    });
    bus.subscribe('op-1', (e) => got.push(e.seq));
    log(bus, 1);
    expect(got).toEqual([1]);
  });
});

describe('format SSE', () => {
  it('formatSse / SseParser aller-retour, heartbeat sans id', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    const e1 = log(bus, 1);
    const hb = bus.publish('op-1', { type: 'heartbeat' });
    const wire = formatSse(e1) + formatSse(hb);
    expect(formatSse(hb)).not.toContain('id:');
    const parser = new SseParser();
    // découpage arbitraire du flux
    const msgs = [...parser.push(wire.slice(0, 17)), ...parser.push(wire.slice(17))];
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.id).toBe('1');
    expect(JSON.parse(msgs[0]?.data ?? '{}')).toEqual(e1);
    expect(msgs[1]?.event).toBe('heartbeat');
  });

  it('parseLastEventId', () => {
    expect(parseLastEventId('42')).toBe(42);
    expect(parseLastEventId(' 7 ')).toBe(7);
    expect(parseLastEventId('-1')).toBeUndefined();
    expect(parseLastEventId('abc')).toBeUndefined();
    expect(parseLastEventId(null)).toBeUndefined();
  });
});
