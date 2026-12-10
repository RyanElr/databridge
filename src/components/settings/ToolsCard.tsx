'use client';

import { CheckCircle2, CircleAlert, CircleDashed, CircleHelp, RotateCw, TriangleAlert } from 'lucide-react';
import { CopyButton } from '@/components/common/CopyButton';
import { ErrorState } from '@/components/common/ErrorState';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { formatRelative } from '@/lib/client/format';
import { toolStatusLabel } from '@/lib/client/operationModel';
import type { QueryState } from '@/lib/client/hooks';
import type { ToolDetection, ToolsPayload } from '@/lib/system';
import { cn } from '@/lib/utils';

const STATUS: Record<ToolDetection['status'], { label: string; icon: typeof CheckCircle2; tone: string; badge: 'success' | 'warning' | 'destructive' | 'outline' }> = {
  found: { label: toolStatusLabel('found'), icon: CheckCircle2, tone: 'text-success', badge: 'success' },
  outdated: { label: toolStatusLabel('outdated'), icon: TriangleAlert, tone: 'text-warning', badge: 'warning' },
  missing: { label: toolStatusLabel('missing'), icon: CircleAlert, tone: 'text-destructive', badge: 'destructive' },
  error: { label: toolStatusLabel('error'), icon: CircleAlert, tone: 'text-destructive', badge: 'destructive' },
  unknown: { label: toolStatusLabel('unknown'), icon: CircleHelp, tone: 'text-muted-foreground', badge: 'outline' },
};

/** Détection de mongodump / mongorestore et instructions d'installation (résultats réels uniquement). */
export function ToolsStatus({ state, onRecheck }: { state: QueryState<ToolsPayload> & { reload: () => void }; onRecheck: () => void }) {
  if (state.data === null) {
    if (state.status === 'error') return <ErrorState error={state.error} title="Impossible de vérifier les outils MongoDB" onRetry={onRecheck} />;
    return (
      <div className="space-y-2" aria-busy="true">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  }
  const data = state.data;
  const needsInstall = data.detection === 'unavailable' || data.tools.some((t) => t.status !== 'found');

  return (
    <div className="space-y-4">
      {data.detection === 'unavailable' && (
        <Alert>
          <CircleDashed />
          <AlertTitle>Détection automatique pas encore disponible</AlertTitle>
          <AlertDescription>
            <p>L’état des outils ci-dessous est inconnu, et non supposé. La détection sera activée dans une prochaine mise à jour.</p>
          </AlertDescription>
        </Alert>
      )}

      <ul className="divide-y rounded-lg border">
        {data.tools.map((tool) => {
          const s = STATUS[tool.status];
          return (
            <li key={tool.name} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center" data-testid={`tool-${tool.name}`}>
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <s.icon className={cn('mt-0.5 size-4 shrink-0', s.tone)} aria-hidden />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-medium">{tool.name}</span>
                    {tool.version && <Badge variant="secondary">v{tool.version}</Badge>}
                  </div>
                  <p className="mt-0.5 font-mono text-xs break-all text-muted-foreground">{tool.path ?? tool.message ?? '—'}</p>
                  {tool.path && tool.message && <p className="mt-0.5 text-xs text-muted-foreground">{tool.message}</p>}
                  {tool.source && <p className="mt-0.5 text-xs text-muted-foreground">Origine&nbsp;: {tool.source}</p>}
                </div>
              </div>
              <Badge variant={s.badge} className="self-start sm:self-center">
                {s.label}
              </Badge>
            </li>
          );
        })}
      </ul>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          Version minimale {data.minVersion} · vérifiée {formatRelative(data.checkedAt)}
        </span>
        <Button variant="outline" size="sm" onClick={onRecheck} disabled={state.status === 'loading'}>
          <RotateCw className={cn(state.status === 'loading' && 'animate-spin')} /> Vérifier de nouveau
        </Button>
      </div>

      {data.searched.length > 0 && (
        <details className="group rounded-lg border px-4 py-2.5 text-sm">
          <summary className="cursor-pointer text-muted-foreground transition-colors select-none hover:text-foreground">
            Dossiers parcourus ({data.searched.length})
          </summary>
          <ol className="mt-2 space-y-1">
            {data.searched.map((s, i) => (
              <li key={`${s.dir}-${i}`} className="flex flex-wrap items-baseline gap-x-2 text-xs">
                <span className="w-4 text-right text-muted-foreground tabular-nums">{i + 1}.</span>
                <span className="font-mono break-all">{s.dir}</span>
                <span className="text-muted-foreground">{s.source}</span>
              </li>
            ))}
          </ol>
        </details>
      )}

      {data.installHints.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">{needsInstall ? 'Installer les MongoDB Database Tools' : 'Instructions d’installation'}</h3>
          <Tabs defaultValue={data.installHints.some((h) => h.os === data.platform) ? data.platform : data.installHints[0]?.os}>
            <TabsList>
              {data.installHints.map((h) => (
                <TabsTrigger key={h.os} value={h.os}>
                  {h.label}
                  {h.os === data.platform && <span className="sr-only"> (cet ordinateur)</span>}
                </TabsTrigger>
              ))}
            </TabsList>
            {data.installHints.map((h) => (
              <TabsContent key={h.os} value={h.os} className="space-y-2">
                {h.commands.length > 0 && (
                  <div className="space-y-1.5">
                    {h.commands.map((cmd) => (
                      <div key={cmd} className="flex items-center gap-2 rounded-md border bg-muted/30 py-1 pr-1 pl-3">
                        <code className="min-w-0 flex-1 overflow-x-auto font-mono text-xs whitespace-nowrap">
                          <span className="text-muted-foreground select-none">$ </span>
                          {cmd}
                        </code>
                        <CopyButton value={cmd} label="Copier la commande" />
                      </div>
                    ))}
                  </div>
                )}
                {h.notes.map((n) => (
                  <p key={n} className="text-xs text-muted-foreground">
                    {n}
                  </p>
                ))}
                {h.url && (
                  <p className="text-xs text-muted-foreground">
                    Page de téléchargement officielle&nbsp;: <span className="font-mono break-all select-all">{h.url}</span>
                  </p>
                )}
                <p className="text-xs text-muted-foreground">Ces commandes ne sont jamais exécutées par DataBridge.</p>
              </TabsContent>
            ))}
          </Tabs>
        </div>
      )}
    </div>
  );
}
