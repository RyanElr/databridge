import { plural } from '@/lib/client/format';
import { CHECK_ORDER, countChecks } from '@/lib/client/operationModel';
import { cn } from '@/lib/utils';
import type { CheckResult } from '@/server/types';
import { CheckStatusIcon } from './StatusBadge';

/** Synthèse « n réussis · n avertissements · n échoués · n non effectués » (accords : 0 et 1 au singulier). */
export function CheckSummary({ checks, className }: { checks: CheckResult[]; className?: string }) {
  const c = countChecks(checks);
  const parts: { key: string; n: number; label: string; className: string }[] = [
    { key: 'pass', n: c.pass, label: plural(c.pass, 'réussi'), className: 'text-success' },
    { key: 'warn', n: c.warn, label: plural(c.warn, 'avertissement'), className: 'text-warning' },
    { key: 'fail', n: c.fail, label: plural(c.fail, 'échoué'), className: 'text-destructive' },
    { key: 'skipped', n: c.skipped, label: plural(c.skipped, 'non effectué'), className: 'text-muted-foreground' },
  ];
  return (
    <p className={cn('flex flex-wrap gap-x-3 gap-y-1 text-xs', className)}>
      {parts.map((p) => (
        <span key={p.key} className={cn('tabular-nums', p.n === 0 ? 'text-muted-foreground' : p.className)}>
          {p.n} {p.label}
        </span>
      ))}
    </p>
  );
}

/**
 * Liste de contrôles (réussi / avertissement / échoué / non effectué) avec leur détail réel.
 * `sort` : les échecs et avertissements d'abord.
 */
export function CheckList({ checks, sort = false, className }: { checks: CheckResult[]; sort?: boolean; className?: string }) {
  const list = sort ? [...checks].sort((a, b) => CHECK_ORDER[a.status] - CHECK_ORDER[b.status]) : checks;
  if (list.length === 0) return <p className="text-sm text-muted-foreground">Aucun contrôle n’a été communiqué.</p>;
  return (
    <ul className={cn('divide-y rounded-lg border bg-card', className)} data-testid="check-list">
      {list.map((c, i) => (
        <li key={`${c.id}-${i}`} className="flex gap-3 px-4 py-3" data-check-id={c.id} data-check-status={c.status}>
          <CheckStatusIcon status={c.status} className="mt-0.5" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <p className="text-sm font-medium">{c.label}</p>
              <code className="text-[11px] text-muted-foreground">{c.id}</code>
            </div>
            {c.detail && <p className="mt-0.5 text-sm break-words text-muted-foreground">{c.detail}</p>}
          </div>
        </li>
      ))}
    </ul>
  );
}
