'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Activity } from 'lucide-react';
import { PageHeader } from '@/components/common/Page';
import { OperationsTable, PAGE_SIZE } from '@/components/operations/OperationsTable';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { STATUS_LABELS, TYPE_LABELS } from '@/lib/client/operationModel';
import type { OperationStatus, OperationType } from '@/server/types';

const TYPES = Object.keys(TYPE_LABELS) as OperationType[];
const STATUSES = Object.keys(STATUS_LABELS) as OperationStatus[];

/** Historique de toutes les opérations, filtres et page dans l'URL (partageables, retour arrière). */
export function ActivityView() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const rawType = params.get('type');
  const rawStatus = params.get('status');
  const type = TYPES.includes(rawType as OperationType) ? (rawType as OperationType) : undefined;
  const status = STATUSES.includes(rawStatus as OperationStatus) ? (rawStatus as OperationStatus) : undefined;
  const offset = Math.max(0, Math.floor(Number(params.get('offset') ?? 0) / PAGE_SIZE) * PAGE_SIZE) || 0;

  const update = (next: { type?: string | null; status?: string | null; offset?: number }) => {
    const sp = new URLSearchParams(params.toString());
    for (const k of ['type', 'status'] as const) {
      if (k in next) {
        const v = next[k];
        if (v && v !== 'all') sp.set(k, v);
        else sp.delete(k);
      }
    }
    if (next.offset !== undefined && next.offset > 0) sp.set('offset', String(next.offset));
    else sp.delete('offset');
    const qs = sp.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  const filtered = type !== undefined || status !== undefined;

  return (
    <>
      <PageHeader title="Activité" description="Toutes les migrations, sauvegardes, restaurations, comparaisons et imports lancés sur cet ordinateur." />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Select value={type ?? 'all'} onValueChange={(v) => update({ type: v, offset: 0 })}>
          <SelectTrigger size="sm" className="w-44" aria-label="Filtrer par type">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Tous les types</SelectItem>
            {TYPES.map((t) => (
              <SelectItem key={t} value={t}>
                {TYPE_LABELS[t]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={status ?? 'all'} onValueChange={(v) => update({ status: v, offset: 0 })}>
          <SelectTrigger size="sm" className="w-52" aria-label="Filtrer par statut">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Tous les statuts</SelectItem>
            {STATUSES.map((s) => (
              <SelectItem key={s} value={s}>
                {STATUS_LABELS[s]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {filtered && (
          <Button variant="ghost" size="sm" onClick={() => update({ type: null, status: null, offset: 0 })}>
            Effacer les filtres
          </Button>
        )}
      </div>
      <OperationsTable
        type={type}
        status={status}
        offset={offset}
        onOffsetChange={(o) => update({ offset: o })}
        showType
        hrefFor={(op) => `/activity/${encodeURIComponent(op.id)}`}
        empty={{
          icon: Activity,
          title: filtered ? 'Aucune opération ne correspond à ces filtres' : 'Aucune activité pour l’instant',
          description: filtered
            ? 'Essayer d’autres filtres.'
            : 'Les migrations, sauvegardes, restaurations, comparaisons et imports seront listés ici.',
        }}
      />
    </>
  );
}
