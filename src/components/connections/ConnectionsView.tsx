'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Cable, Loader2, Plus, RotateCw } from 'lucide-react';
import { EmptyState } from '@/components/common/EmptyState';
import { ErrorState } from '@/components/common/ErrorState';
import { PageHeader } from '@/components/common/Page';
import { TableSkeleton } from '@/components/common/Skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { connectionAddress, connectionsApi } from '@/lib/client/connections';
import { formatRelative } from '@/lib/client/format';
import { useAsyncQuery } from '@/lib/client/hooks';
import { cn } from '@/lib/utils';
import type { ConnectionProfileDTO } from '@/server/types';
import { ConnectionActions } from './ConnectionActions';
import { ConnectionEditDialog } from './ConnectionEditDialog';
import { ConnectionFormDialog } from './ConnectionFormDialog';
import { DeleteConnectionDialog } from './DeleteConnectionDialog';
import { SecretStorageBadge } from './SecretStorageBadge';
import type { TestState } from './TestResult';
import { useConnectionTest } from './useConnectionTest';

export function ConnectionsView() {
  const query = useAsyncQuery<ConnectionProfileDTO[]>('connections', (signal) => connectionsApi.list({ signal }));
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<ConnectionProfileDTO | null>(null);
  const [deleting, setDeleting] = useState<ConnectionProfileDTO | null>(null);
  const { states, runTest } = useConnectionTest(query.reload);

  const connections = query.data ?? [];
  const firstLoad = query.status === 'loading' && query.data === null;

  return (
    <>
      <PageHeader
        title="Connexions"
        description="Serveurs MongoDB disponibles pour explorer, migrer, sauvegarder et comparer. Les mots de passe ne sont jamais affichés ni enregistrés dans la base de l’application."
        actions={
          <>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" size="icon" onClick={query.reload} disabled={query.status === 'loading'} aria-label="Actualiser">
                  <RotateCw className={cn(query.status === 'loading' && !firstLoad && 'animate-spin')} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Actualiser</TooltipContent>
            </Tooltip>
            <Button onClick={() => setCreateOpen(true)} data-testid="new-connection">
              <Plus /> Nouvelle connexion
            </Button>
          </>
        }
      />

      {query.status === 'error' && <ErrorState error={query.error} title="Impossible de charger les connexions" onRetry={query.reload} className="mb-4" />}

      {firstLoad ? (
        <TableSkeleton rows={3} columns={4} />
      ) : connections.length === 0 ? (
        query.status === 'success' && (
          <EmptyState
            icon={Cable}
            title="Aucune connexion pour l’instant"
            description="Ajouter un serveur MongoDB avec une chaîne de connexion ou des champs séparés. La connexion peut être testée avant d’être enregistrée."
            action={
              <Button onClick={() => setCreateOpen(true)}>
                <Plus /> Nouvelle connexion
              </Button>
            }
          />
        )
      ) : (
        <ul className="divide-y overflow-hidden rounded-lg border bg-card" aria-label="Connexions">
          {connections.map((c) => (
            <ConnectionRow
              key={c.id}
              connection={c}
              test={states[c.id]}
              onTest={() => void runTest(c.id, c.name)}
              onEdit={() => setEditing(c)}
              onDelete={() => setDeleting(c)}
            />
          ))}
        </ul>
      )}

      <ConnectionFormDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onSaved={() => {
          setCreateOpen(false);
          query.reload();
        }}
      />
      {editing && (
        <ConnectionEditDialog
          connection={editing}
          open
          onOpenChange={(open) => !open && setEditing(null)}
          onSaved={() => {
            setEditing(null);
            query.reload();
          }}
        />
      )}
      {deleting && (
        <DeleteConnectionDialog
          connection={deleting}
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            query.reload();
          }}
        />
      )}
    </>
  );
}

function TestIndicator({ state, lastTestedAt }: { state: TestState | undefined; lastTestedAt?: string }) {
  if (state?.kind === 'running') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3 animate-spin" aria-hidden /> Test en cours…
      </span>
    );
  }
  if (state?.kind === 'failure') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-destructive" title={state.message}>
        <span className="size-1.5 rounded-full bg-destructive" aria-hidden /> Injoignable
      </span>
    );
  }
  if (state?.kind === 'success') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-success">
        <span className="size-1.5 rounded-full bg-success" aria-hidden /> Joignable
      </span>
    );
  }
  return (
    <span className="text-xs text-muted-foreground">
      {lastTestedAt ? `Testée ${formatRelative(lastTestedAt)}` : 'Jamais testée'}
    </span>
  );
}

function ConnectionRow({
  connection: c,
  test,
  onTest,
  onEdit,
  onDelete,
}: {
  connection: ConnectionProfileDTO;
  test: TestState | undefined;
  onTest: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const version = test?.kind === 'success' ? test.result.serverInfo?.version.raw : undefined;
  return (
    <li className="group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/30">
      <span className="hidden size-8 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground sm:flex">
        <Cable className="size-4" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link
            href={`/connections/${encodeURIComponent(c.id)}`}
            className="truncate text-sm font-medium outline-none hover:underline focus-visible:underline"
          >
            {c.name}
          </Link>
          {c.scheme === 'mongodb+srv' && <Badge variant="secondary">SRV</Badge>}
          {c.tls.enabled && <Badge variant="secondary">TLS</Badge>}
          {version && <Badge variant="success">MongoDB {version}</Badge>}
        </div>
        <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
          {c.username ? `${c.username}@` : ''}
          {connectionAddress(c).replace(/^mongodb(\+srv)?:\/\//, '')}
        </p>
      </div>
      <div className="hidden shrink-0 items-center gap-3 md:flex">
        <SecretStorageBadge connection={c} />
        <div className="w-28 text-right">
          <TestIndicator state={test} lastTestedAt={c.lastTestedAt} />
        </div>
      </div>
      <ConnectionActions id={c.id} name={c.name} onTest={onTest} onEdit={onEdit} onDelete={onDelete} />
    </li>
  );
}
