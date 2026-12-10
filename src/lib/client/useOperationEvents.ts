'use client';

import { useEffect, useReducer } from 'react';
import type {
  DestinationState,
  LogLevel,
  LogSource,
  Operation,
  OperationEvent,
  OperationStatus,
  ProgressState,
} from '@/server/types';
import { baseHeaders } from './api';

/**
 * Lecture du flux SSE d'une opération par `fetch` + `ReadableStream` (pour envoyer
 * l'en-tête du jeton et utiliser `AbortController`). Reprise automatique avec
 * `Last-Event-ID` après une coupure, tant que l'opération n'est pas terminée.
 */

export interface SseMessage {
  id?: string;
  event: string;
  data: string;
}

/** Analyseur SSE incrémental (format standard : champs id / event / data, lignes `:` ignorées). */
export class SseParser {
  private buffer = '';
  private id: string | undefined;
  private event = '';
  private data: string[] = [];

  push(chunk: string): SseMessage[] {
    this.buffer += chunk;
    const out: SseMessage[] = [];
    for (;;) {
      const m = /\r\n|\r|\n/.exec(this.buffer);
      if (!m) break;
      // Un \r final peut précéder un \n du morceau suivant : attendre.
      if (m[0] === '\r' && m.index === this.buffer.length - 1) break;
      const line = this.buffer.slice(0, m.index);
      this.buffer = this.buffer.slice(m.index + m[0].length);
      if (line === '') {
        if (this.data.length > 0) {
          out.push({ ...(this.id !== undefined ? { id: this.id } : {}), event: this.event || 'message', data: this.data.join('\n') });
        }
        this.event = '';
        this.data = [];
        continue;
      }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') this.data.push(value);
      else if (field === 'event') this.event = value;
      else if (field === 'id' && !value.includes('\0')) this.id = value;
    }
    return out;
  }
}

export interface OperationLogLine {
  seq: number;
  ts: number;
  level: LogLevel;
  source: LogSource;
  message: string;
}

export interface OperationEventsState {
  operation: Operation | null;
  progress: ProgressState | null;
  status: OperationStatus | null;
  destState: DestinationState | null;
  phase: { name: string; index: number; total: number } | null;
  logs: OperationLogLine[];
  warnings: { code: string; message: string; ts: number }[];
  lastSeq: number;
  connected: boolean;
  error: string | null;
  /** Vrai si le serveur a répondu 404 (opération inconnue) : décidé sur le statut HTTP, pas sur un texte. */
  notFound: boolean;
}

export const MAX_CLIENT_LOGS = 500;
const TERMINAL: OperationStatus[] = ['cancelled', 'failed', 'succeeded', 'interrupted'];

export const initialOperationEventsState: OperationEventsState = {
  operation: null,
  progress: null,
  status: null,
  destState: null,
  phase: null,
  logs: [],
  warnings: [],
  lastSeq: 0,
  connected: false,
  error: null,
  notFound: false,
};

type Action =
  | { type: 'event'; event: OperationEvent }
  | { type: 'connected'; value: boolean }
  | { type: 'error'; message: string | null }
  | { type: 'notFound' }
  | { type: 'reset' };

/** Réducteur pur (testable) appliquant un événement à l'état. */
export function operationEventsReducer(state: OperationEventsState, action: Action): OperationEventsState {
  switch (action.type) {
    case 'reset':
      return initialOperationEventsState;
    case 'connected':
      return { ...state, connected: action.value, error: action.value ? null : state.error };
    case 'error':
      return { ...state, error: action.message };
    case 'notFound':
      return { ...state, notFound: true, connected: false, error: 'Opération introuvable.' };
    case 'event': {
      const e = action.event;
      const lastSeq = e.type === 'heartbeat' ? state.lastSeq : Math.max(state.lastSeq, e.seq);
      switch (e.type) {
        case 'snapshot':
          return {
            ...state,
            lastSeq,
            operation: e.operation,
            progress: e.progress,
            status: e.operation.status,
            destState: e.operation.destState,
          };
        case 'phase': {
          // Nouvelle étape : le temps restant de l'étape précédente n'a plus de sens.
          const changed = state.phase?.name !== e.phase;
          const progress = changed && state.progress && state.progress.etaMs !== null ? { ...state.progress, etaMs: null } : state.progress;
          return { ...state, lastSeq, progress, phase: { name: e.phase, index: e.index, total: e.total } };
        }
        case 'progress':
          return { ...state, lastSeq, progress: e.progress };
        case 'log': {
          const logs = [...state.logs, { seq: e.seq, ts: e.ts, level: e.level, source: e.source, message: e.message }];
          return { ...state, lastSeq, logs: logs.length > MAX_CLIENT_LOGS ? logs.slice(-MAX_CLIENT_LOGS) : logs };
        }
        case 'warning':
          return { ...state, lastSeq, warnings: [...state.warnings, { code: e.code, message: e.message, ts: e.ts }] };
        case 'status':
          return {
            ...state,
            lastSeq,
            status: e.status,
            destState: e.destState,
            operation: state.operation ? { ...state.operation, status: e.status, destState: e.destState } : null,
          };
        case 'heartbeat':
          return state;
      }
      return state;
    }
  }
}

export interface UseOperationEventsOptions {
  enabled?: boolean;
}

/** Abonnement aux événements d'une opération (`GET /api/operations/[id]/events`). */
export function useOperationEvents(opId: string | null, opts: UseOperationEventsOptions = {}): OperationEventsState {
  const [state, dispatch] = useReducer(operationEventsReducer, initialOperationEventsState);
  const enabled = opts.enabled ?? true;

  useEffect(() => {
    if (!opId || !enabled) return;
    dispatch({ type: 'reset' });
    const ctrl = new AbortController();
    let lastSeq: number | undefined;
    let terminal = false;
    let attempt = 0;

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        ctrl.signal.addEventListener('abort', () => {
          clearTimeout(t);
          resolve();
        });
      });

    const connect = async () => {
      while (!ctrl.signal.aborted && !terminal) {
        try {
          const headers = baseHeaders({ Accept: 'text/event-stream' });
          headers.set('Accept', 'text/event-stream');
          if (lastSeq !== undefined) headers.set('Last-Event-ID', String(lastSeq));
          const res = await fetch(`/api/operations/${encodeURIComponent(opId)}/events`, {
            headers,
            signal: ctrl.signal,
            cache: 'no-store',
            credentials: 'same-origin',
          });
          if (!res.ok || !res.body) {
            if (res.status === 404) {
              dispatch({ type: 'notFound' });
              return;
            }
            throw new Error(`HTTP ${res.status}`);
          }
          dispatch({ type: 'connected', value: true });
          attempt = 0;
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          const parser = new SseParser();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            for (const msg of parser.push(value)) {
              let event: OperationEvent;
              try {
                event = JSON.parse(msg.data) as OperationEvent;
              } catch {
                continue;
              }
              if (event.type !== 'heartbeat') lastSeq = event.seq;
              if (event.type === 'status' && TERMINAL.includes(event.status)) terminal = true;
              if (event.type === 'snapshot' && TERMINAL.includes(event.operation.status)) terminal = true;
              dispatch({ type: 'event', event });
            }
          }
        } catch (err) {
          if (ctrl.signal.aborted) return;
          dispatch({ type: 'error', message: err instanceof Error ? 'Flux d’événements interrompu.' : 'Erreur du flux d’événements.' });
        }
        dispatch({ type: 'connected', value: false });
        if (terminal || ctrl.signal.aborted) return;
        attempt += 1;
        await sleep(Math.min(10_000, 1000 * 2 ** Math.min(attempt - 1, 4)));
      }
    };
    void connect();
    return () => ctrl.abort();
  }, [opId, enabled]);

  return state;
}
