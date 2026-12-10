'use client';

import Link from 'next/link';
import { ArrowRight, ChevronLeft } from 'lucide-react';
import { CopyButton } from '@/components/common/CopyButton';
import { ErrorState } from '@/components/common/ErrorState';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDateTime } from '@/lib/client/format';
import { useApiQuery } from '@/lib/client/hooks';
import { TYPE_LABELS } from '@/lib/client/operationModel';
import type { OperationDetail } from '@/lib/client/operations';
import { useConnections } from '@/lib/client/useShared';
import { DbRefCard } from './DbRefLabel';

/**
 * En-tête d'une page de détail : retour, type, identifiant copiable, date, puis
 * source (à gauche) et destination (à droite). Aucune adresse ni aucun secret.
 */
export function OperationHeader({
  opId,
  back,
  labels = { source: 'Source', destination: 'Destination' },
  actions,
}: {
  opId: string;
  back: { href: string; label: string };
  labels?: { source: string; destination: string };
  actions?: React.ReactNode;
}) {
  const detail = useApiQuery<OperationDetail>(`/api/operations/${encodeURIComponent(opId)}`);
  const { byId } = useConnections();
  const op = detail.data?.operation;

  return (
    <div className="mb-6 space-y-4">
      <Link href={back.href} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ChevronLeft className="size-4" aria-hidden /> {back.label}
      </Link>
      {detail.status === 'error' && !op ? (
        <ErrorState error={detail.error} title="Impossible de charger cette opération" onRetry={detail.reload} />
      ) : (
        <>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div className="min-w-0 space-y-1">
              {op ? <h1 className="text-xl font-semibold tracking-tight">{TYPE_LABELS[op.type]}</h1> : <Skeleton className="h-7 w-32" />}
              <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
                <span className="font-mono text-xs">{opId}</span>
                <CopyButton value={opId} label="Copier l’identifiant de l’opération" />
                {op && <span>· créée le {formatDateTime(op.createdAt)}</span>}
              </p>
            </div>
            {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
          </div>
          {op && (op.sourceRef || op.destRef) && (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-stretch">
              <DbRefCard title={labels.source} dbRef={op.sourceRef} byId={byId} />
              {op.destRef && (
                <>
                  <div className="flex items-center justify-center text-muted-foreground">
                    <ArrowRight className="size-4 rotate-90 sm:rotate-0" aria-label="vers" />
                  </div>
                  <DbRefCard title={labels.destination} dbRef={op.destRef} byId={byId} tone="primary" />
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
