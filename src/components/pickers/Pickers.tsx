'use client';

import { useId, useMemo, useState } from 'react';
import Link from 'next/link';
import { Eye, RotateCw, Search, Table2, Timer } from 'lucide-react';
import { ErrorState } from '@/components/common/ErrorState';
import { TableSkeleton } from '@/components/common/Skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { connectionAddress, connectionsApi } from '@/lib/client/connections';
import { formatBytes, formatNumber, plural } from '@/lib/client/format';
import { useAsyncQuery, type QueryState } from '@/lib/client/hooks';
import { collectionTypeLabel, SYSTEM_DBS } from '@/lib/client/operationModel';
import { cn } from '@/lib/utils';
import type { CollectionSummary, ConnectionProfileDTO, DatabaseSummary } from '@/server/types';

/** Sélecteur de connexion enregistrée (nom et adresse sans secret). */
export function ConnectionSelect({
  id,
  connections,
  value,
  onChange,
  disabled,
  placeholder = 'Choisir une connexion',
  invalid,
}: {
  id: string;
  connections: QueryState<ConnectionProfileDTO[]> & { reload: () => void };
  value: string | null;
  onChange: (id: string) => void;
  disabled?: boolean;
  placeholder?: string;
  invalid?: boolean;
}) {
  if (connections.data === null) {
    if (connections.status === 'error') return <ErrorState error={connections.error} title="Impossible de charger les connexions" onRetry={connections.reload} />;
    return <Skeleton className="h-9 w-full" />;
  }
  if (connections.data.length === 0) {
    return (
      <p className="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground">
        Aucune connexion pour l’instant.{' '}
        <Link href="/connections" className="text-primary underline-offset-4 hover:underline">
          En ajouter une dans Connexions
        </Link>
        .
      </p>
    );
  }
  return (
    <Select value={value ?? undefined} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger id={id} className="w-full" aria-invalid={invalid || undefined}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {connections.data.map((c) => (
          <SelectItem key={c.id} value={c.id} textValue={c.name}>
            <span className="truncate">{c.name}</span>
            <span className="truncate font-mono text-xs text-muted-foreground">{connectionAddress(c).replace(/^mongodb(\+srv)?:\/\//, '')}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Bases d'une connexion (`null` : rien de chargé). */
export function useDatabases(connectionId: string | null) {
  return useAsyncQuery<DatabaseSummary[]>(connectionId ? `pick-dbs:${connectionId}` : null, (signal) =>
    connectionsApi.databases(connectionId as string, { signal }),
  );
}

/** Collections d'une base (`null` : rien de chargé). */
export function useCollections(connectionId: string | null, db: string | null) {
  return useAsyncQuery<CollectionSummary[]>(connectionId && db ? `pick-cols:${connectionId}:${db}` : null, (signal) =>
    connectionsApi.collections(connectionId as string, db as string, { signal }),
  );
}

/** Sélecteur de base existante (bases système exclues). */
export function DatabaseSelect({
  id,
  databases,
  value,
  onChange,
  disabled,
  invalid,
}: {
  id: string;
  databases: (QueryState<DatabaseSummary[]> & { reload: () => void }) | null;
  value: string | null;
  onChange: (db: string) => void;
  disabled?: boolean;
  invalid?: boolean;
}) {
  if (!databases) {
    return (
      <Select disabled>
        <SelectTrigger id={id} className="w-full">
          <SelectValue placeholder="Choisir d’abord une connexion" />
        </SelectTrigger>
      </Select>
    );
  }
  if (databases.data === null) {
    if (databases.status === 'error') return <ErrorState error={databases.error} title="Impossible de lister les bases" onRetry={databases.reload} />;
    return <Skeleton className="h-9 w-full" />;
  }
  const list = databases.data.filter((d) => !SYSTEM_DBS.has(d.name));
  if (list.length === 0) {
    return <p className="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground">Aucune base utilisateur sur ce serveur.</p>;
  }
  return (
    <div className="flex gap-2">
      <Select value={value ?? undefined} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id} className="w-full min-w-0" aria-invalid={invalid || undefined}>
          <SelectValue placeholder="Choisir une base" />
        </SelectTrigger>
        <SelectContent>
          {list.map((d) => (
            <SelectItem key={d.name} value={d.name} textValue={d.name}>
              <span className="truncate font-mono text-[13px]">{d.name}</span>
              <span className="text-xs text-muted-foreground">{formatBytes(d.sizeOnDisk)}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button type="button" variant="outline" size="icon" onClick={databases.reload} aria-label="Recharger les bases" disabled={databases.status === 'loading'}>
        <RotateCw className={cn(databases.status === 'loading' && 'animate-spin')} />
      </Button>
    </div>
  );
}

const TYPE_ICON = { collection: Table2, view: Eye, timeseries: Timer } as const;

export type CollectionSelection = Set<string>;

/**
 * Sélection de collections : comptes, tailles et index réels ; « tout sélectionner ».
 * `selected` contient les noms retenus.
 */
export function CollectionPicker({
  state,
  selected,
  onChange,
  disabled,
}: {
  state: QueryState<CollectionSummary[]> & { reload: () => void };
  selected: CollectionSelection;
  onChange: (next: CollectionSelection) => void;
  disabled?: boolean;
}) {
  const [filter, setFilter] = useState('');
  const uid = useId();
  const all = useMemo(() => state.data ?? [], [state.data]);
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? all.filter((c) => c.name.toLowerCase().includes(q)) : all;
  }, [all, filter]);

  if (state.data === null) {
    if (state.status === 'error') return <ErrorState error={state.error} title="Impossible de lister les collections" onRetry={state.reload} />;
    return <TableSkeleton rows={4} columns={5} />;
  }
  if (all.length === 0) {
    return <p className="rounded-md border border-dashed px-3 py-6 text-center text-sm text-muted-foreground">Cette base ne contient aucune collection.</p>;
  }

  const allSelected = all.every((c) => selected.has(c.name));
  const someSelected = !allSelected && all.some((c) => selected.has(c.name));
  const setAll = (on: boolean) => onChange(on ? new Set(all.map((c) => c.name)) : new Set());
  const toggle = (name: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(name);
    else next.delete(name);
    onChange(next);
  };
  const chosen = all.filter((c) => selected.has(c.name) && c.type !== 'view');
  const sum = (f: (c: CollectionSummary) => number | null) => {
    let t = 0;
    for (const c of chosen) {
      const v = f(c);
      if (v === null) return null;
      t += v;
    }
    return t;
  };
  const docCount = sum((c) => c.count);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative max-w-xs flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filtrer les collections" className="pl-8" aria-label="Filtrer les collections" />
        </div>
        <p className="text-sm text-muted-foreground tabular-nums" aria-live="polite">
          {selected.size} sur {all.length} {plural(selected.size, 'sélectionnée')} · {formatNumber(docCount)}{' '}
          {plural(docCount ?? 2, 'document')} · {formatBytes(sum((c) => c.dataSize))}
        </p>
      </div>
      <div className="max-h-[26rem] overflow-auto rounded-lg border bg-card">
        <Table>
          <TableHeader className="sticky top-0 z-10 bg-card">
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-10">
                <Checkbox
                  checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                  onCheckedChange={(v) => setAll(v === true)}
                  aria-label="Sélectionner toutes les collections"
                  disabled={disabled}
                  data-testid="select-all-collections"
                />
              </TableHead>
              <TableHead>Collection</TableHead>
              <TableHead className="text-right">Documents</TableHead>
              <TableHead className="text-right">Taille des données</TableHead>
              <TableHead className="text-right">Index</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((c, i) => {
              const Icon = TYPE_ICON[c.type] ?? Table2;
              const checked = selected.has(c.name);
              return (
                <TableRow key={c.name} data-state={checked ? 'selected' : undefined}>
                  <TableCell>
                    <Checkbox
                      id={`${uid}-${i}`}
                      checked={checked}
                      onCheckedChange={(v) => toggle(c.name, v === true)}
                      disabled={disabled}
                    />
                  </TableCell>
                  <TableCell className="max-w-[18rem]">
                    <label htmlFor={`${uid}-${i}`} className="flex cursor-pointer items-center gap-2">
                      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="truncate font-mono text-[13px]">{c.name}</span>
                      {c.type !== 'collection' && <Badge variant="secondary">{collectionTypeLabel(c.type)}</Badge>}
                    </label>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(c.count)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatBytes(c.dataSize)}</TableCell>
                  <TableCell className="text-right tabular-nums">{c.type === 'view' ? '—' : c.indexes.length}</TableCell>
                </TableRow>
              );
            })}
            {visible.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="py-6 text-center text-muted-foreground">
                  Aucun résultat pour «&nbsp;{filter}&nbsp;».
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
