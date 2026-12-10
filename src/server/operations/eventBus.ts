import type { Operation, OperationEvent, OperationEventInput, ProgressState } from '../types';

/**
 * Bus d'événements par opération (diffusion SSE).
 * - `seq` strictement croissant par opération, à partir de 1 ;
 * - tampon circulaire des 500 derniers événements pour la reprise (`Last-Event-ID`) ;
 * - si l'événement demandé n'est plus dans le tampon (trou), un `snapshot` est envoyé ;
 * - `heartbeat` toutes les 15 s par abonné (non mémorisé, ne fait pas avancer `seq`).
 */

export const DEFAULT_BUFFER_SIZE = 500;
export const DEFAULT_HEARTBEAT_MS = 15_000;
export const DEFAULT_MAX_RETAINED = 100;

export interface Snapshot {
  operation: Operation;
  progress: ProgressState;
}

export interface SubscribeOptions {
  /** Dernier `seq` reçu par le client (en-tête Last-Event-ID). */
  lastSeq?: number;
  /** Fournit l'état courant ; utilisé à la première connexion et en cas de trou. */
  snapshot?: () => Snapshot | null;
  /** 0 pour désactiver (tests). */
  heartbeatMs?: number;
  onClose?: () => void;
}

export interface Subscription {
  /** Nombre d'événements rejoués depuis le tampon. */
  replayed: number;
  /** Vrai si des événements manquaient (trou couvert par un snapshot si disponible). */
  gap: boolean;
  /** Vrai si un snapshot a été envoyé. */
  snapshotSent: boolean;
  unsubscribe(): void;
}

type Listener = (event: OperationEvent) => void;

interface Subscriber {
  listener: Listener;
  onClose?: () => void;
  timer: ReturnType<typeof setInterval> | null;
}

interface Channel {
  seq: number;
  buffer: OperationEvent[];
  subscribers: Set<Subscriber>;
  closed: boolean;
  updatedAt: number;
}

export interface EventBusOptions {
  bufferSize?: number;
  heartbeatMs?: number;
  maxRetainedOps?: number;
  now?: () => number;
}

export class EventBus {
  private readonly channels = new Map<string, Channel>();
  private readonly bufferSize: number;
  private readonly heartbeatMs: number;
  private readonly maxRetained: number;
  private readonly now: () => number;

  constructor(opts: EventBusOptions = {}) {
    this.bufferSize = Math.max(1, opts.bufferSize ?? DEFAULT_BUFFER_SIZE);
    this.heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.maxRetained = Math.max(1, opts.maxRetainedOps ?? DEFAULT_MAX_RETAINED);
    this.now = opts.now ?? Date.now;
  }

  private channel(opId: string): Channel {
    let ch = this.channels.get(opId);
    if (!ch) {
      ch = { seq: 0, buffer: [], subscribers: new Set(), closed: false, updatedAt: this.now() };
      this.channels.set(opId, ch);
      this.evict();
    }
    return ch;
  }

  private deliver(ch: Channel, event: OperationEvent): void {
    for (const sub of ch.subscribers) {
      try {
        sub.listener(event);
      } catch {
        // un abonné défaillant ne doit pas bloquer les autres
      }
    }
  }

  /** Publie un événement : attribue `seq` et `ts`, le mémorise puis le diffuse. */
  publish(opId: string, body: OperationEventInput): OperationEvent {
    const ch = this.channel(opId);
    if (body.type === 'heartbeat') {
      const hb = { type: 'heartbeat', opId, seq: ch.seq, ts: this.now() } as OperationEvent;
      this.deliver(ch, hb);
      return hb;
    }
    ch.seq += 1;
    ch.updatedAt = this.now();
    const event = { ...body, opId, seq: ch.seq, ts: ch.updatedAt } as OperationEvent;
    ch.buffer.push(event);
    if (ch.buffer.length > this.bufferSize) ch.buffer.splice(0, ch.buffer.length - this.bufferSize);
    this.deliver(ch, event);
    return event;
  }

  lastSeq(opId: string): number {
    return this.channels.get(opId)?.seq ?? 0;
  }

  /** Événements de `seq` > `afterSeq` encore disponibles ; `gap` si certains ont été évincés. */
  eventsSince(opId: string, afterSeq: number): { events: OperationEvent[]; gap: boolean } {
    const ch = this.channels.get(opId);
    if (!ch || ch.buffer.length === 0) return { events: [], gap: !!ch && afterSeq < ch.seq };
    if (afterSeq >= ch.seq) return { events: [], gap: false };
    const first = ch.buffer[0]?.seq ?? ch.seq + 1;
    const gap = afterSeq + 1 < first;
    return { events: ch.buffer.filter((e) => e.seq > afterSeq), gap };
  }

  subscribe(opId: string, listener: Listener, opts: SubscribeOptions = {}): Subscription {
    const ch = this.channel(opId);
    const sub: Subscriber = { listener, onClose: opts.onClose, timer: null };

    let replayed = 0;
    let gap = false;
    let snapshotSent = false;
    const sendSnapshot = (): boolean => {
      const snap = opts.snapshot?.();
      if (!snap) return false;
      listener({ type: 'snapshot', opId, seq: ch.seq, ts: this.now(), operation: snap.operation, progress: snap.progress });
      return true;
    };

    const lastSeq = opts.lastSeq;
    if (lastSeq === undefined || !Number.isFinite(lastSeq) || lastSeq < 0 || lastSeq > ch.seq) {
      // Première connexion (ou identifiant incohérent) : état complet, sinon tout le tampon.
      snapshotSent = sendSnapshot();
      if (!snapshotSent) {
        for (const e of ch.buffer) listener(e);
        replayed = ch.buffer.length;
        gap = (ch.buffer[0]?.seq ?? 1) > 1;
      }
    } else {
      const since = this.eventsSince(opId, lastSeq);
      gap = since.gap;
      if (gap) {
        snapshotSent = sendSnapshot();
        if (!snapshotSent) {
          for (const e of since.events) listener(e);
          replayed = since.events.length;
        }
      } else {
        for (const e of since.events) listener(e);
        replayed = since.events.length;
      }
    }

    ch.subscribers.add(sub);
    const hbMs = opts.heartbeatMs ?? this.heartbeatMs;
    if (hbMs > 0) {
      sub.timer = setInterval(() => {
        try {
          listener({ type: 'heartbeat', opId, seq: ch.seq, ts: this.now() });
        } catch {
          // ignoré
        }
      }, hbMs);
      sub.timer.unref?.();
    }

    let active = true;
    return {
      replayed,
      gap,
      snapshotSent,
      unsubscribe: () => {
        if (!active) return;
        active = false;
        if (sub.timer) clearInterval(sub.timer);
        ch.subscribers.delete(sub);
      },
    };
  }

  /** L'opération est terminée : les abonnés sont prévenus ; le tampon reste pour la reprise. */
  close(opId: string): void {
    const ch = this.channels.get(opId);
    if (!ch || ch.closed) return;
    ch.closed = true;
    for (const sub of [...ch.subscribers]) {
      if (sub.timer) clearInterval(sub.timer);
      ch.subscribers.delete(sub);
      try {
        sub.onClose?.();
      } catch {
        // ignoré
      }
    }
    this.evict();
  }

  isClosed(opId: string): boolean {
    return this.channels.get(opId)?.closed ?? false;
  }

  subscriberCount(opId: string): number {
    return this.channels.get(opId)?.subscribers.size ?? 0;
  }

  /** Évince les canaux terminés et sans abonné les plus anciens au-delà de la limite. */
  private evict(): void {
    if (this.channels.size <= this.maxRetained) return;
    const candidates = [...this.channels.entries()]
      .filter(([, ch]) => ch.closed && ch.subscribers.size === 0)
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [id] of candidates) {
      if (this.channels.size <= this.maxRetained) break;
      this.channels.delete(id);
    }
  }

  /** Arrête tous les minuteurs (arrêt du serveur, tests). */
  dispose(): void {
    for (const ch of this.channels.values()) {
      for (const sub of ch.subscribers) if (sub.timer) clearInterval(sub.timer);
      ch.subscribers.clear();
    }
    this.channels.clear();
  }
}

/** Sérialise un événement au format SSE standard. Le heartbeat n'a pas d'`id` (ne déplace pas Last-Event-ID). */
export function formatSse(event: OperationEvent): string {
  const lines: string[] = [];
  if (event.type !== 'heartbeat') lines.push(`id: ${event.seq}`);
  lines.push(`event: ${event.type}`);
  lines.push(`data: ${JSON.stringify(event)}`);
  return `${lines.join('\n')}\n\n`;
}

/** Interprète l'en-tête Last-Event-ID. */
export function parseLastEventId(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || !/^\d{1,15}$/.test(value.trim())) return undefined;
  return Number(value.trim());
}
