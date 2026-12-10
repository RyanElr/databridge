'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LogLevel, LogSource } from '@/server/types';
import { errorMessage, isAbortError } from './api';
import { operationsApi } from './operations';
import type { OperationLogLine } from './useOperationEvents';

export interface LogLine {
  key: string;
  ts: number;
  level: LogLevel;
  source: LogSource;
  message: string;
}

const PAGE = 500;

/** Écart maximal entre l'horodatage enregistré et celui du flux pour une même ligne. */
const SAME_LINE_MS = 2000;

/**
 * Fusionne le journal enregistré (SQLite, paginé) et les lignes reçues en direct (SSE),
 * dans l'ordre chronologique. Une ligne en direct est un doublon si une ligne enregistrée
 * a le même niveau, la même source et le même message à ±2 s (les deux horodatages sont
 * pris séparément par le serveur) ; chaque ligne enregistrée n'absorbe qu'une ligne directe.
 */
export function mergeLogs(
  stored: { id: number; ts: number; level: LogLevel; source: LogSource; message: string }[],
  live: OperationLogLine[],
): LogLine[] {
  const pool = new Map<string, number[]>();
  const out: LogLine[] = [];
  for (const l of stored) {
    const k = `${l.level}|${l.source}|${l.message}`;
    const list = pool.get(k);
    if (list) list.push(l.ts);
    else pool.set(k, [l.ts]);
    out.push({ key: `db-${l.id}`, ts: l.ts, level: l.level, source: l.source, message: l.message });
  }
  const extra: LogLine[] = [];
  for (const l of live) {
    const list = pool.get(`${l.level}|${l.source}|${l.message}`);
    const i = list ? list.findIndex((ts) => Math.abs(ts - l.ts) <= SAME_LINE_MS) : -1;
    if (list && i !== -1) {
      list.splice(i, 1);
      continue;
    }
    extra.push({ key: `sse-${l.seq}`, ts: l.ts, level: l.level, source: l.source, message: l.message });
  }
  if (extra.length === 0) return out;
  return [...out, ...extra].sort((a, b) => a.ts - b.ts);
}

/**
 * Journal d'une opération : pages enregistrées (`GET /logs`, curseur `afterId`) chargées
 * une fois le flux ouvert (`ready`), complétées par les lignes en direct.
 */
export function useOperationLogs(opId: string | null, live: OperationLogLine[], ready: boolean) {
  const [stored, setStored] = useState<{ id: number; ts: number; level: LogLevel; source: LogSource; message: string }[]>([]);
  const [cursor, setCursor] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef<string | null>(null);
  const ctrl = useRef<AbortController | null>(null);

  const loadPage = useCallback(
    async (afterId: number) => {
      if (!opId) return;
      ctrl.current?.abort();
      const c = new AbortController();
      ctrl.current = c;
      setLoading(true);
      setError(null);
      try {
        const page = await operationsApi.logs(opId, { afterId, limit: PAGE }, { signal: c.signal });
        if (c.signal.aborted) return;
        setStored((prev) => (afterId === 0 ? page.items : [...prev, ...page.items]));
        setCursor(page.nextAfterId);
        setHasMore(page.hasMore);
      } catch (err) {
        if (!isAbortError(err)) setError(errorMessage(err));
      } finally {
        if (!c.signal.aborted) setLoading(false);
      }
    },
    [opId],
  );

  useEffect(() => {
    if (!opId || !ready || started.current === opId) return;
    started.current = opId;
    void loadPage(0);
  }, [opId, ready, loadPage]);

  useEffect(() => () => ctrl.current?.abort(), []);

  const lines = useMemo(() => mergeLogs(stored, live), [stored, live]);
  const loadMore = useCallback(() => void loadPage(cursor), [loadPage, cursor]);
  const reload = useCallback(() => void loadPage(0), [loadPage]);
  return { lines, hasMore, loading, error, loadMore, reload };
}
