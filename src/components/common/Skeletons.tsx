import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

/** Squelette de liste/tableau pendant le chargement. */
export function TableSkeleton({ rows = 4, columns = 4, className }: { rows?: number; columns?: number; className?: string }) {
  return (
    <div className={cn('overflow-hidden rounded-lg border', className)} aria-busy="true" aria-label="Chargement">
      <div className="flex gap-4 border-b bg-muted/30 px-3 py-2.5">
        {Array.from({ length: columns }, (_, i) => (
          <Skeleton key={i} className="h-3 flex-1" />
        ))}
      </div>
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className="flex gap-4 border-b px-3 py-3.5 last:border-0">
          {Array.from({ length: columns }, (_, c) => (
            <Skeleton key={c} className={cn('h-3.5 flex-1', c === 0 && 'max-w-48')} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function CardSkeleton({ className }: { className?: string }) {
  return (
    <div className={cn('space-y-3 rounded-lg border p-5', className)} aria-busy="true" aria-label="Chargement">
      <Skeleton className="h-4 w-40" />
      <Skeleton className="h-3 w-64 max-w-full" />
      <Skeleton className="h-9 w-full" />
    </div>
  );
}
