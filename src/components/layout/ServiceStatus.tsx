'use client';

import { useEffect, useState } from 'react';
import type { HealthPayload } from '@/app/api/health/route';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { api, isAbortError } from '@/lib/client/api';
import { cn } from '@/lib/utils';

type State = { kind: 'loading' } | { kind: 'ok'; data: HealthPayload } | { kind: 'error' };

const REFRESH_MS = 30_000;

/** Indicateur réel de l'état du service local (GET /api/health), rafraîchi toutes les 30 s. */
export function ServiceStatus({ collapsed = false }: { collapsed?: boolean }) {
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    let ctrl = new AbortController();
    const load = () => {
      ctrl.abort();
      ctrl = new AbortController();
      api
        .get<HealthPayload>('/api/health', { signal: ctrl.signal })
        .then((data) => setState({ kind: 'ok', data }))
        .catch((err: unknown) => {
          if (!isAbortError(err)) setState({ kind: 'error' });
        });
    };
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => {
      clearInterval(t);
      ctrl.abort();
    };
  }, []);

  const tone =
    state.kind === 'ok' ? (state.data.status === 'ok' ? 'bg-success' : 'bg-warning') : state.kind === 'error' ? 'bg-destructive' : 'bg-muted-foreground/50';
  const label =
    state.kind === 'loading'
      ? 'Vérification du service…'
      : state.kind === 'error'
        ? 'Service injoignable'
        : state.data.status === 'ok'
          ? 'Service local actif'
          : 'Service dégradé';
  const detail =
    state.kind === 'ok'
      ? `v${state.data.version} · historique ${state.data.history} · secrets ${state.data.secretStore ?? 'non initialisés'}`
      : null;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          className={cn('flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground', collapsed && 'justify-center px-0')}
          role="status"
          aria-label={label}
          data-testid="service-status"
        >
          <span className="relative flex size-2 shrink-0">
            {state.kind === 'ok' && state.data.status === 'ok' && (
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-40 [animation-duration:2.5s]" />
            )}
            <span className={cn('relative inline-flex size-2 rounded-full', tone)} />
          </span>
          {!collapsed && <span className="truncate">{label}</span>}
        </div>
      </TooltipTrigger>
      <TooltipContent side="right">{detail ?? label}</TooltipContent>
    </Tooltip>
  );
}
