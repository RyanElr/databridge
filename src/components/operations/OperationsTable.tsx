'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react';
import { EmptyState } from '@/components/common/EmptyState';
import { ErrorState } from '@/components/common/ErrorState';
import { TableSkeleton } from '@/components/common/Skeletons';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatBytes, formatDuration, formatNumber, formatRelative } from '@/lib/client/format';
import { useAsyncQuery } from '@/lib/client/hooks';
import { isActive, TYPE_LABELS } from '@/lib/client/operationModel';
import { operationsApi, type OperationListResult, type OperationView } from '@/lib/client/operations';
import { useConnections } from '@/lib/client/useShared';
import type { OperationStatus, OperationType } from '@/server/types';
import { RefPair } from './DbRefLabel';
import { OperationStatusBadge, TypeBadge } from './StatusBadge';

export const PAGE_SIZE = 20;

/** URL de détail d'une opération selon son type. */
export function operationHref(op: Pick<OperationView, 'id' | 'type'>): string {
  const id = encodeURIComponent(op.id);
  if (op.type === 'migration') return `/migrations/${id}`;
  if (op.type === 'compare') return `/compare/${id}`;
  return `/activity/${id}`;
}

/**
 * Historique d'opérations paginé (données réelles de `GET /api/operations`).
 * Rafraîchi toutes les 3 s tant qu'une opération de la page est en cours.
 */
export function OperationsTable({
  type,
  status,
  offset,
  onOffsetChange,
  showType = false,
  empty,
  hrefFor = operationHref,
}: {
  type?: OperationType;
  status?: OperationStatus;
  offset: number;
  onOffsetChange: (offset: number) => void;
  showType?: boolean;
  empty: { icon: LucideIcon; title: string; description: string; action?: React.ReactNode };
  hrefFor?: (op: OperationView) => string;
}) {
  const router = useRouter();
  const { byId } = useConnections();
  const query = useAsyncQuery<OperationListResult>(`ops:${type ?? ''}:${status ?? ''}:${offset}`, (signal) =>
    operationsApi.list({ type, status, limit: PAGE_SIZE, offset }, { signal }),
  );

  const anyActive = query.data?.items.some((o) => isActive(o.status)) ?? false;
  const { reload } = query;
  useEffect(() => {
    if (!anyActive) return;
    const t = setInterval(reload, 3000);
    return () => clearInterval(t);
  }, [anyActive, reload]);

  if (query.data === null) {
    if (query.status === 'error') return <ErrorState error={query.error} title="Impossible de charger l’historique" onRetry={query.reload} />;
    return <TableSkeleton rows={4} columns={showType ? 6 : 5} />;
  }
  const { items, total } = query.data;
  if (total === 0) {
    return <EmptyState icon={empty.icon} title={empty.title} description={empty.description} action={empty.action} />;
  }

  const open = (op: OperationView) => router.push(hrefFor(op));
  const from = total === 0 ? 0 : offset + 1;
  const to = Math.min(offset + items.length, total);

  return (
    <div className="space-y-3">
      {query.status === 'error' && <ErrorState error={query.error} title="Impossible d’actualiser l’historique" onRetry={query.reload} />}
      <div className="overflow-hidden rounded-lg border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Statut</TableHead>
              {showType && <TableHead>Type</TableHead>}
              <TableHead>{type === 'compare' ? 'A → B' : 'Source → Destination'}</TableHead>
              <TableHead>Démarrée</TableHead>
              <TableHead className="text-right">Durée</TableHead>
              <TableHead className="text-right">Documents</TableHead>
              <TableHead className="hidden text-right md:table-cell">Volume</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((op) => (
              <TableRow
                key={op.id}
                className="cursor-pointer"
                tabIndex={0}
                onClick={() => open(op)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    open(op);
                  }
                }}
                aria-label={`Ouvrir l’opération ${op.id} (${TYPE_LABELS[op.type].toLowerCase()})`}
                data-op-id={op.id}
              >
                <TableCell>
                  <OperationStatusBadge status={op.status} />
                </TableCell>
                {showType && (
                  <TableCell>
                    <TypeBadge type={op.type} />
                  </TableCell>
                )}
                <TableCell className="max-w-[26rem]">
                  <RefPair source={op.sourceRef} destination={op.destRef} byId={byId} />
                </TableCell>
                <TableCell className="text-muted-foreground" title={op.startedAt ?? op.createdAt}>
                  {formatRelative(op.startedAt ?? op.createdAt)}
                </TableCell>
                <TableCell className="text-right tabular-nums">{formatDuration(op.durationMs ?? null)}</TableCell>
                <TableCell className="text-right tabular-nums">{op.docsDone > 0 ? formatNumber(op.docsDone) : '—'}</TableCell>
                <TableCell className="hidden text-right tabular-nums md:table-cell">{op.bytesDone > 0 ? formatBytes(op.bytesDone) : '—'}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <Pagination from={from} to={to} total={total} offset={offset} pageSize={PAGE_SIZE} onOffsetChange={onOffsetChange} />
    </div>
  );
}

export function Pagination({
  from,
  to,
  total,
  offset,
  pageSize,
  onOffsetChange,
}: {
  from: number;
  to: number;
  total: number;
  offset: number;
  pageSize: number;
  onOffsetChange: (o: number) => void;
}) {
  return (
    <nav className="flex items-center justify-between gap-3 text-sm" aria-label="Pagination">
      <p className="text-muted-foreground tabular-nums">
        {formatNumber(from)}–{formatNumber(to)} sur {formatNumber(total)}
      </p>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={offset === 0} onClick={() => onOffsetChange(Math.max(0, offset - pageSize))}>
          <ChevronLeft /> Précédent
        </Button>
        <Button variant="outline" size="sm" disabled={offset + pageSize >= total} onClick={() => onOffsetChange(offset + pageSize)}>
          Suivant <ChevronRight />
        </Button>
      </div>
    </nav>
  );
}
