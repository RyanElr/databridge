import { CheckCircle2, CircleAlert, Loader2, TriangleAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import type { ConnectionTestResult } from '@/lib/client/connections';
import { cn } from '@/lib/utils';

export type TestState =
  | { kind: 'idle' }
  | { kind: 'running' }
  | { kind: 'success'; result: Extract<ConnectionTestResult, { ok: true }> }
  | { kind: 'failure'; message: string; hint?: string };

const TOPOLOGY: Record<string, string> = {
  standalone: 'Serveur autonome',
  replicaSet: 'Replica set',
  sharded: 'Cluster shardé',
  unknown: 'Topologie inconnue',
};

/** Résultat d'un test de connexion : seules les informations renvoyées par le serveur sont affichées. */
export function TestResult({ state, stale = false, className }: { state: TestState; stale?: boolean; className?: string }) {
  if (state.kind === 'idle') return null;
  if (state.kind === 'running') {
    return (
      <div className={cn('flex items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2.5 text-sm text-muted-foreground', className)} role="status">
        <Loader2 className="size-4 animate-spin" aria-hidden /> Test de la connexion…
      </div>
    );
  }
  if (state.kind === 'failure') {
    return (
      <div className={cn('flex gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm', className)} role="alert">
        <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
        <div className="min-w-0">
          <p className="font-medium text-destructive">Échec de la connexion</p>
          <p className="break-words text-muted-foreground">{state.message}</p>
          {state.hint && <p className="mt-1 break-words text-xs text-muted-foreground">{state.hint}</p>}
        </div>
      </div>
    );
  }

  const { result } = state;
  const info = result.serverInfo;
  const privileges = result.privileges ?? [];
  return (
    <div
      className={cn('space-y-2 rounded-lg border border-success/30 bg-success/5 px-3 py-2.5 text-sm', stale && 'opacity-60', className)}
      role="status"
    >
      <div className="flex flex-wrap items-center gap-2">
        <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden />
        <span className="font-medium text-success">Connexion réussie</span>
        {typeof result.latencyMs === 'number' && <span className="text-xs text-muted-foreground">{Math.round(result.latencyMs)}&nbsp;ms</span>}
        {stale && <span className="text-xs text-muted-foreground">· réglages modifiés depuis ce test</span>}
      </div>
      {(info || result.identity) && (
        <div className="flex flex-wrap gap-1.5 pl-6">
          {info && <Badge variant="secondary">MongoDB {info.version.raw}</Badge>}
          {info && <Badge variant="secondary">{TOPOLOGY[info.topology] ?? info.topology}</Badge>}
          {info?.atlas && <Badge variant="secondary">Atlas</Badge>}
          {info?.fcv && <Badge variant="outline">FCV {info.fcv}</Badge>}
          {result.identity?.setName && <Badge variant="outline">rs: {result.identity.setName}</Badge>}
          {result.identity?.isMongos && <Badge variant="outline">mongos</Badge>}
        </div>
      )}
      {privileges.length > 0 && (
        <ul className="space-y-1 pl-6">
          {privileges.map((p) => (
            <li key={`${p.db}-${p.need}`} className="flex items-start gap-1.5 text-xs text-muted-foreground">
              {p.status === 'pass' ? (
                <CheckCircle2 className="mt-px size-3.5 shrink-0 text-success" aria-hidden />
              ) : (
                <TriangleAlert className={cn('mt-px size-3.5 shrink-0', p.status === 'fail' ? 'text-destructive' : 'text-warning')} aria-hidden />
              )}
              <span>
                Accès en {p.need === 'read' ? 'lecture' : 'écriture'} sur <span className="font-mono">{p.db}</span>&nbsp;: {p.detail}
              </span>
            </li>
          ))}
        </ul>
      )}
      {result.warnings.map((w) => (
        <p key={w} className="flex items-start gap-1.5 pl-6 text-xs text-warning">
          <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden /> {w}
        </p>
      ))}
    </div>
  );
}
