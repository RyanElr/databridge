'use client';

import { useState } from 'react';
import { AlertCircle, Cable, ChevronRight, Database, Eye, Loader2, Table2, Timer } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { errorMessage } from '@/lib/client/api';
import { connectionsApi } from '@/lib/client/connections';
import { useAsyncQuery, type QueryState } from '@/lib/client/hooks';
import { cn } from '@/lib/utils';
import type { CollectionSummary, ConnectionProfileDTO, DatabaseSummary } from '@/server/types';

export interface TreeSelection {
  connectionId: string | null;
  db: string | null;
}

type DatabasesState = QueryState<DatabaseSummary[]>;
type CollectionsState = QueryState<CollectionSummary[]>;

const COLLECTION_ICON = { collection: Table2, view: Eye, timeseries: Timer } as const;

/**
 * Arbre connexion -> bases -> collections. Les bases sont chargées à l'ouverture d'une
 * connexion ; les collections affichées sont celles de la base sélectionnée (déjà chargées
 * par la vue principale, aucune requête en double).
 */
export function DatabaseTree({
  connections,
  selection,
  selectedDatabases,
  selectedCollections,
  onSelectConnection,
  onSelectDb,
  onSelectCollection,
}: {
  connections: ConnectionProfileDTO[];
  selection: TreeSelection;
  selectedDatabases: DatabasesState | null;
  selectedCollections: CollectionsState | null;
  onSelectConnection: (id: string) => void;
  onSelectDb: (connectionId: string, db: string) => void;
  onSelectCollection: (c: CollectionSummary) => void;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(selection.connectionId ? [selection.connectionId] : []));

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <ul role="tree" aria-label="Connexions et bases" className="space-y-0.5 text-sm">
      {connections.map((c) => {
        const isSelected = selection.connectionId === c.id;
        const isOpen = expanded.has(c.id);
        return (
          <li key={c.id} role="treeitem" aria-expanded={isOpen} aria-selected={isSelected && !selection.db}>
            <button
              type="button"
              onClick={() => {
                if (isSelected && !selection.db) {
                  toggle(c.id);
                } else {
                  onSelectConnection(c.id);
                  setExpanded((prev) => new Set(prev).add(c.id));
                }
              }}
              className={cn(
                'flex h-8 w-full items-center gap-1.5 rounded-md px-1.5 text-left transition-colors outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40',
                isSelected && !selection.db && 'bg-accent font-medium',
              )}
            >
              <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-90')} aria-hidden />
              <Cable className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate">{c.name}</span>
            </button>
            {isOpen && (
              <ConnectionDatabases
                connectionId={c.id}
                preloaded={isSelected ? selectedDatabases : null}
                selectedDb={isSelected ? selection.db : null}
                selectedCollections={selectedCollections}
                onSelectDb={(db) => onSelectDb(c.id, db)}
                onSelectCollection={onSelectCollection}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function ConnectionDatabases({
  connectionId,
  preloaded,
  selectedDb,
  selectedCollections,
  onSelectDb,
  onSelectCollection,
}: {
  connectionId: string;
  preloaded: DatabasesState | null;
  selectedDb: string | null;
  selectedCollections: CollectionsState | null;
  onSelectDb: (db: string) => void;
  onSelectCollection: (c: CollectionSummary) => void;
}) {
  // Connexion non sélectionnée : chargement propre au nœud.
  const own = useAsyncQuery<DatabaseSummary[]>(preloaded ? null : `tree-dbs:${connectionId}`, (signal) =>
    connectionsApi.databases(connectionId, { signal }),
  );
  const state = preloaded ?? own;

  if (state.data === null) {
    if (state.status === 'error') {
      return (
        <p className="flex items-start gap-1.5 py-1 pr-2 pl-7 text-xs text-destructive" role="alert">
          <AlertCircle className="mt-px size-3 shrink-0" aria-hidden />
          <span className="break-words">{errorMessage(state.error)}</span>
        </p>
      );
    }
    return (
      <div className="space-y-1.5 py-1.5 pl-7" aria-busy="true">
        <Skeleton className="h-3 w-28" />
        <Skeleton className="h-3 w-20" />
      </div>
    );
  }

  if (state.data.length === 0) {
    return <p className="py-1 pl-7 text-xs text-muted-foreground">Aucune base</p>;
  }

  return (
    <ul role="group" className="space-y-0.5 py-0.5 pl-4">
      {state.data.map((db) => {
        const active = selectedDb === db.name;
        return (
          <li key={db.name} role="treeitem" aria-selected={active} aria-expanded={active}>
            <button
              type="button"
              onClick={() => onSelectDb(db.name)}
              className={cn(
                'flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left transition-colors outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40',
                active && 'bg-accent font-medium text-accent-foreground',
              )}
            >
              <Database className={cn('size-3.5 shrink-0', active ? 'text-primary' : 'text-muted-foreground')} aria-hidden />
              <span className="truncate font-mono text-[13px]">{db.name}</span>
            </button>
            {active && selectedCollections && <CollectionLeaves state={selectedCollections} onSelect={onSelectCollection} />}
          </li>
        );
      })}
    </ul>
  );
}

function CollectionLeaves({ state, onSelect }: { state: CollectionsState; onSelect: (c: CollectionSummary) => void }) {
  if (state.data === null) {
    return state.status === 'error' ? null : (
      <div className="flex items-center gap-1.5 py-1 pl-8 text-xs text-muted-foreground">
        <Loader2 className="size-3 animate-spin" aria-hidden /> Chargement…
      </div>
    );
  }
  if (state.data.length === 0) return <p className="py-1 pl-8 text-xs text-muted-foreground">Aucune collection</p>;
  return (
    <ul role="group" className="py-0.5 pl-5">
      {state.data.map((c) => {
        const Icon = COLLECTION_ICON[c.type] ?? Table2;
        return (
          <li key={c.name} role="treeitem" aria-selected={false}>
            <button
              type="button"
              onClick={() => onSelect(c)}
              className="flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
            >
              <Icon className="size-3 shrink-0" aria-hidden />
              <span className="truncate font-mono text-xs">{c.name}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
