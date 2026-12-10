import { CheckCircle2, CircleDashed, CircleSlash, Loader2, TriangleAlert, XCircle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import {
  DEST_STATE_LABELS,
  DEST_STATE_TONE,
  STATUS_LABELS,
  STATUS_TONE,
  TYPE_LABELS,
} from '@/lib/client/operationModel';
import { cn } from '@/lib/utils';
import type { CheckStatus, DestinationState, OperationStatus, OperationType } from '@/server/types';

export function OperationStatusBadge({ status, className }: { status: OperationStatus; className?: string }) {
  const Icon =
    status === 'running' || status === 'cancelling'
      ? Loader2
      : status === 'succeeded'
        ? CheckCircle2
        : status === 'failed'
          ? XCircle
          : status === 'queued'
            ? CircleDashed
            : status === 'interrupted'
              ? TriangleAlert
              : CircleSlash;
  return (
    <Badge variant={STATUS_TONE[status]} className={className} data-status={status}>
      <Icon className={cn((status === 'running' || status === 'cancelling') && 'animate-spin')} aria-hidden />
      {STATUS_LABELS[status]}
    </Badge>
  );
}

export function DestStateBadge({ state, className }: { state: DestinationState; className?: string }) {
  return (
    <Badge variant={DEST_STATE_TONE[state]} className={className}>
      {DEST_STATE_LABELS[state]}
    </Badge>
  );
}

export function TypeBadge({ type }: { type: OperationType }) {
  return <Badge variant="outline">{TYPE_LABELS[type]}</Badge>;
}

const CHECK_META: Record<CheckStatus, { label: string; icon: typeof CheckCircle2; className: string }> = {
  pass: { label: 'Réussi', icon: CheckCircle2, className: 'text-success' },
  warn: { label: 'Avertissement', icon: TriangleAlert, className: 'text-warning' },
  fail: { label: 'Échoué', icon: XCircle, className: 'text-destructive' },
  skipped: { label: 'Non effectué', icon: CircleSlash, className: 'text-muted-foreground' },
};

export function CheckStatusIcon({ status, className }: { status: CheckStatus; className?: string }) {
  const meta = CHECK_META[status];
  const Icon = meta.icon;
  return <Icon className={cn('size-4 shrink-0', meta.className, className)} aria-label={meta.label} role="img" />;
}

export function CheckStatusBadge({ status }: { status: CheckStatus }) {
  const variant = status === 'pass' ? 'success' : status === 'warn' ? 'warning' : status === 'fail' ? 'destructive' : 'outline';
  return <Badge variant={variant}>{CHECK_META[status].label}</Badge>;
}
