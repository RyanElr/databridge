'use client';

import { useEffect, useMemo, useState } from 'react';
import type { ConnectionProfileDTO } from '@/server/types';
import type { ToolsPayload } from '@/lib/system';
import { connectionsApi } from './connections';
import { useApiQuery, useAsyncQuery } from './hooks';

/** Liste des connexions enregistrées et index par identifiant (affichage des noms). */
export function useConnections() {
  const query = useAsyncQuery<ConnectionProfileDTO[]>('shared-connections', (signal) => connectionsApi.list({ signal }));
  const byId = useMemo(() => new Map((query.data ?? []).map((c) => [c.id, c])), [query.data]);
  return { ...query, list: query.data ?? [], byId };
}

export interface ToolsReadiness {
  /** `null` : détection en cours ou indisponible (aucune conclusion inventée). */
  ready: boolean | null;
  reason: string | null;
}

/** Les outils MongoDB sont-ils utilisables ? (détection réelle de `/api/system/tools`) */
export function useToolsReadiness(): ToolsReadiness {
  const { data } = useApiQuery<ToolsPayload>('/api/system/tools');
  if (!data || data.detection !== 'available') return { ready: null, reason: null };
  const problems = data.tools.filter((t) => t.status !== 'found');
  if (problems.length === 0) return { ready: true, reason: null };
  return {
    ready: false,
    reason: `${problems.map((t) => t.name).join(' et ')} ${problems.length > 1 ? 'ne sont pas disponibles' : 'n’est pas disponible'} (MongoDB Database Tools ${data.minVersion} ou plus récents nécessaires). Les configurer dans Réglages.`,
  };
}

/** Horloge réelle rafraîchie à intervalle (temps écoulé affiché pendant une opération). */
export function useNow(intervalMs: number, enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, enabled]);
  return now;
}
