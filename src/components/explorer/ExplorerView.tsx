'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Cable, ChevronRight, Database, FolderTree, RotateCw, Search, Table2 } from 'lucide-react';
import { EmptyState } from '@/components/common/EmptyState';
import { ErrorState } from '@/components/common/ErrorState';
import { PageHeader } from '@/components/common/Page';
import { TableSkeleton } from '@/components/common/Skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { connectionsApi } from '@/lib/client/connections';
import { formatBytes, formatNumber } from '@/lib/client/format';
import { useAsyncQuery } from '@/lib/client/hooks';
import type { CollectionSummary, ConnectionProfileDTO, DatabaseSummary } from '@/server/types';
import { CollectionDetailsSheet } from './CollectionDetailsSheet';
import { CollectionTable } from './CollectionTable';
import { DatabaseTree } from './DatabaseTree';

const SYSTEM_DBS = new Set(['admin', 'local', 'config']);

/** Somme exacte, ou `null` dès qu'une valeur manque (jamais de total partiel présenté comme complet). */
function exactSum(values: (number | null)[]): number | null {
  let total = 0;
  for (const v of values) {
    if (v === null) return null;
    total += v;
  }
  return total;
}

export function ExplorerView() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const connectionId = params.get('connection');
  const db = connectionId ? params.get('db') : null;

  const [treeOpen, setTreeOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [selectedCollection, setSelectedCollection] = useState<CollectionSummary | null>(null);

  const connections = useAsyncQuery<ConnectionProfileDTO[]>('explorer-connections', (signal) => connectionsApi.list({ signal }));
  const databases = useAsyncQuery<DatabaseSummary[]>(connectionId ? `dbs:${connectionId}` : null, (signal) =>
    connectionsApi.databases(connectionId as string, { signal }),
  );
  const collections = useAsyncQuery<CollectionSummary[]>(connectionId && db ? `cols:${connectionId}:${db}` : null, (signal) =>
    connectionsApi.collections(connectionId as string, db as string, { signal }),
  );

  const navigate = (next: { connection?: string | null; db?: string | null }) => {
    const sp = new URLSearchParams();
    if (next.connection) sp.set('connection', next.connection);
    if (next.connection && next.db) sp.set('db', next.db);
    const qs = sp.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    setFilter('');
    setTreeOpen(false);
  };

  const connectionList = connections.data ?? [];
  const current = connectionList.find((c) => c.id === connectionId) ?? null;
  const dbState = connectionId ? databases : null;
  const colState = connectionId && db ? collections : null;

  const tree =
    connections.data === null ? (
      connections.status === 'error' ? (
        <ErrorState error={connections.error} title="Impossible de charger les connexions" onRetry={connections.reload} />
      ) : (
        <div className="space-y-2 p-1" aria-busy="true">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-4 w-24" />
        </div>
      )
    ) : connectionList.length === 0 ? (
      <p className="px-2 py-1 text-xs text-muted-foreground">Aucune connexion.</p>
    ) : (
      <DatabaseTree
        connections={connectionList}
        selection={{ connectionId, db }}
        selectedDatabases={dbState}
        selectedCollections={colState}
        onSelectConnection={(id) => navigate({ connection: id })}
        onSelectDb={(cid, name) => navigate({ connection: cid, db: name })}
        onSelectCollection={(c) => {
          setTreeOpen(false);
          setSelectedCollection(c);
        }}
      />
    );

  const refresh = () => {
    if (db) collections.reload();
    else if (connectionId) databases.reload();
    connections.reload();
  };

  const noConnections = connections.status === 'success' && connectionList.length === 0;

  return (
    <>
      <PageHeader
        title="Explorateur"
        description="Parcourir les bases et les collections. Lecture seule : rien n’est modifié sur le serveur."
        actions={
          <>
            <Button variant="outline" className="md:hidden" onClick={() => setTreeOpen(true)}>
              <FolderTree /> Parcourir
            </Button>
            <Button variant="outline" size="icon" onClick={refresh} aria-label="Actualiser">
              <RotateCw />
            </Button>
          </>
        }
      />

      {noConnections ? (
        <EmptyState
          icon={Cable}
          title="Aucune connexion à explorer"
          description="Ajouter d’abord une connexion MongoDB. Ses bases et ses collections apparaîtront ici."
          action={
            <Button asChild>
              <Link href="/connections">Aller aux connexions</Link>
            </Button>
          }
        />
      ) : (
        <div className="grid gap-6 md:grid-cols-[15rem_minmax(0,1fr)] lg:grid-cols-[17rem_minmax(0,1fr)]">
          <aside className="hidden md:block" aria-label="Arborescence">
            <div className="sticky top-6 rounded-lg border bg-card">
              <div className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">Connexions</div>
              <ScrollArea className="max-h-[calc(100dvh-12rem)]">
                <div className="p-1.5">{tree}</div>
              </ScrollArea>
            </div>
          </aside>

          <section className="min-w-0" aria-live="polite">
            {!connectionId ? (
              <EmptyState
                icon={FolderTree}
                title="Choisir une connexion"
                description="Choisir une connexion dans l’arborescence pour lister ses bases."
              />
            ) : (
              <>
                <nav aria-label="Fil d’Ariane" className="mb-4 flex min-w-0 items-center gap-1 text-sm">
                  <button type="button" onClick={() => navigate({ connection: connectionId })} className="truncate text-muted-foreground hover:text-foreground">
                    {current?.name ?? 'Connexion'}
                  </button>
                  {db && (
                    <>
                      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="truncate font-mono font-medium">{db}</span>
                    </>
                  )}
                </nav>
                {db ? (
                  <CollectionsPanel
                    db={db}
                    state={collections}
                    filter={filter}
                    onFilter={setFilter}
                    onRetry={collections.reload}
                    onSelect={setSelectedCollection}
                  />
                ) : (
                  <DatabasesPanel state={databases} onRetry={databases.reload} onSelect={(name) => navigate({ connection: connectionId, db: name })} />
                )}
              </>
            )}
          </section>
        </div>
      )}

      <Sheet open={treeOpen} onOpenChange={setTreeOpen}>
        <SheetContent side="left" className="w-80">
          <SheetHeader>
            <SheetTitle>Parcourir</SheetTitle>
            <SheetDescription>Connexions, bases et collections.</SheetDescription>
          </SheetHeader>
          <ScrollArea className="min-h-0 flex-1 px-3 pb-4">{tree}</ScrollArea>
        </SheetContent>
      </Sheet>

      <CollectionDetailsSheet db={db ?? ''} collection={selectedCollection} onOpenChange={(open) => !open && setSelectedCollection(null)} />
    </>
  );
}

function DatabasesPanel({
  state,
  onRetry,
  onSelect,
}: {
  state: ReturnType<typeof useAsyncQuery<DatabaseSummary[]>>;
  onRetry: () => void;
  onSelect: (db: string) => void;
}) {
  if (state.data === null) {
    if (state.status === 'error') return <ErrorState error={state.error} title="Impossible de lister les bases" onRetry={onRetry} />;
    return <TableSkeleton rows={4} columns={3} />;
  }
  if (state.data.length === 0) {
    return <EmptyState icon={Database} title="Aucune base" description="Ce serveur n’a aucune base visible pour cet utilisateur." />;
  }
  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Base</TableHead>
            <TableHead className="text-right">Collections</TableHead>
            <TableHead className="text-right">Taille sur disque</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {state.data.map((d) => (
            <TableRow
              key={d.name}
              className="cursor-pointer"
              tabIndex={0}
              onClick={() => onSelect(d.name)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelect(d.name);
                }
              }}
            >
              <TableCell>
                <div className="flex items-center gap-2">
                  <Database className="size-3.5 text-muted-foreground" aria-hidden />
                  <span className="font-mono text-[13px]">{d.name}</span>
                  {SYSTEM_DBS.has(d.name) && <Badge variant="outline">système</Badge>}
                  {d.empty === true && <Badge variant="secondary">vide</Badge>}
                </div>
              </TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(d.collectionCount ?? null)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatBytes(d.sizeOnDisk)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function CollectionsPanel({
  db,
  state,
  filter,
  onFilter,
  onRetry,
  onSelect,
}: {
  db: string;
  state: ReturnType<typeof useAsyncQuery<CollectionSummary[]>>;
  filter: string;
  onFilter: (v: string) => void;
  onRetry: () => void;
  onSelect: (c: CollectionSummary) => void;
}) {
  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = state.data ?? [];
    return q ? list.filter((c) => c.name.toLowerCase().includes(q)) : list;
  }, [state.data, filter]);

  if (state.data === null) {
    if (state.status === 'error') return <ErrorState error={state.error} title={`Impossible de lister les collections de ${db}`} onRetry={onRetry} />;
    return <TableSkeleton rows={5} columns={5} />;
  }
  if (state.data.length === 0) {
    return <EmptyState icon={Table2} title="Aucune collection" description={`La base ${db} ne contient aucune collection.`} />;
  }

  const real = state.data.filter((c) => c.type !== 'view');
  const totalDocs = exactSum(real.map((c) => c.count));
  const totalData = exactSum(real.map((c) => c.dataSize));
  const totalIndexes = real.reduce((n, c) => n + c.indexes.length, 0);

  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-4">
        {[
          ['Collections', formatNumber(state.data.length)],
          ['Documents', formatNumber(totalDocs)],
          ['Taille des données', formatBytes(totalData)],
          ['Index', formatNumber(totalIndexes)],
        ].map(([label, value]) => (
          <div key={label} className="bg-card px-4 py-3">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="mt-1 text-lg font-semibold tracking-tight tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>

      <div className="relative max-w-xs">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input value={filter} onChange={(e) => onFilter(e.target.value)} placeholder="Filtrer les collections" className="pl-8" aria-label="Filtrer les collections" />
      </div>

      {filtered.length === 0 ? (
        <EmptyState icon={Search} title="Aucune collection correspondante" description={`Aucun résultat pour « ${filter} ».`} compact />
      ) : (
        <CollectionTable collections={filtered} onSelect={onSelect} />
      )}
    </div>
  );
}
