import { ArrowRight, Database } from 'lucide-react';
import { collectionsLabel } from '@/lib/client/operationModel';
import { cn } from '@/lib/utils';
import type { ConnectionProfileDTO, DbRef } from '@/server/types';

/** Nom de connexion (jamais d'adresse ni de secret) ; connexion supprimée signalée telle quelle. */
export function connectionName(id: string | undefined, byId: Map<string, ConnectionProfileDTO>): string {
  if (!id) return '—';
  return byId.get(id)?.name ?? 'Connexion supprimée';
}

/** « connexion · base » d'une référence d'opération. */
export function DbRefLabel({
  dbRef,
  byId,
  showCollections = false,
  className,
}: {
  dbRef: DbRef | undefined;
  byId: Map<string, ConnectionProfileDTO>;
  showCollections?: boolean;
  className?: string;
}) {
  if (!dbRef) return <span className={cn('text-muted-foreground', className)}>—</span>;
  return (
    <span className={cn('inline-flex min-w-0 flex-col', className)}>
      <span className="truncate font-mono text-[13px]">{dbRef.db}</span>
      <span className="truncate text-xs text-muted-foreground">
        {connectionName(dbRef.connectionId, byId)}
        {showCollections && ` · ${collectionsLabel(dbRef.collections)}`}
      </span>
    </span>
  );
}

/** Source → destination, côte à côte. */
export function RefPair({
  source,
  destination,
  byId,
  className,
}: {
  source: DbRef | undefined;
  destination: DbRef | undefined;
  byId: Map<string, ConnectionProfileDTO>;
  className?: string;
}) {
  return (
    <span className={cn('flex min-w-0 items-center gap-2', className)}>
      <DbRefLabel dbRef={source} byId={byId} className="max-w-[12rem]" />
      {destination && (
        <>
          <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-label="vers" />
          <DbRefLabel dbRef={destination} byId={byId} className="max-w-[12rem]" />
        </>
      )}
    </span>
  );
}

/** Carte d'une base (source ou destination) pour les en-têtes de détail. */
export function DbRefCard({
  title,
  dbRef,
  byId,
  tone = 'default',
}: {
  title: string;
  dbRef: DbRef | undefined;
  byId: Map<string, ConnectionProfileDTO>;
  tone?: 'default' | 'primary';
}) {
  return (
    <div className={cn('min-w-0 flex-1 rounded-lg border bg-card px-4 py-3', tone === 'primary' && 'border-primary/30')}>
      <p className="text-xs text-muted-foreground">{title}</p>
      {dbRef ? (
        <div className="mt-1 flex min-w-0 items-center gap-2">
          <Database className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0">
            <p className="truncate font-mono text-sm font-medium">{dbRef.db}</p>
            <p className="truncate text-xs text-muted-foreground">
              {connectionName(dbRef.connectionId, byId)} · {collectionsLabel(dbRef.collections)}
            </p>
          </div>
        </div>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">—</p>
      )}
    </div>
  );
}
