'use client';

import { useEffect, useMemo, useRef } from 'react';
import Link from 'next/link';
import { Archive, Check, CircleDashed, CircleSlash, Loader2, TriangleAlert, WifiOff, X } from 'lucide-react';
import { CopyButton } from '@/components/common/CopyButton';
import { ErrorState } from '@/components/common/ErrorState';
import { CardSkeleton } from '@/components/common/Skeletons';
import { CompareReportBody } from '@/components/compare/CompareReportView';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatBytes, formatDateTime, formatDuration, formatEta, formatNumber, formatPercent } from '@/lib/client/format';
import { ApiClientError } from '@/lib/client/api';
import { useAsyncQuery } from '@/lib/client/hooks';
import {
  collectionStatusView,
  displayedBytes,
  displayedEtaMs,
  elapsedMs,
  isTerminal,
  phasesFor,
  stepStates,
  type StepView,
} from '@/lib/client/operationModel';
import { operationsApi, type OperationDetail } from '@/lib/client/operations';
import { useOperationEvents, type OperationEventsState } from '@/lib/client/useOperationEvents';
import { useOperationLogs } from '@/lib/client/useOperationLogs';
import { useNow } from '@/lib/client/useShared';
import { cn } from '@/lib/utils';
import type {
  CheckResult,
  CollectionProgress,
  CompareReport,
  Operation,
  OperationStatus,
  ProgressState,
  VerificationReport,
} from '@/server/types';
import { CancelOperationButton } from './CancelOperationButton';
import { ExportReportMenu } from './ExportReportMenu';
import { LogViewer } from './LogViewer';
import { DestinationNotice, OperationWarning, VerificationReportView } from './OutcomeNotices';
import { OperationStatusBadge } from './StatusBadge';

export interface OperationProgressProps {
  opId: string;
  /** Appelé une fois quand l'opération atteint un état final (détail rechargé). */
  onFinished?: (detail: OperationDetail) => void;
  /** Masque le rapport par défaut (la page l'affiche elle-même). */
  hideReport?: boolean;
  /** Contenu ajouté sous le résultat final (ex. rapport de comparaison). */
  renderResult?: (detail: OperationDetail) => React.ReactNode;
}

/**
 * Suivi d'une opération, entièrement fondé sur les données réelles du serveur :
 * étapes publiées, fraction réelle de l'étape (sinon barre indéterminée), documents et
 * volume mesurés, temps restant uniquement s'il est fourni, journal en direct,
 * avertissements, annulation, état final, état de la destination et rapport.
 * Reprise après rechargement : instantané initial puis `Last-Event-ID` (useOperationEvents).
 */
export function OperationProgress({ opId, onFinished, hideReport = false, renderResult }: OperationProgressProps) {
  const events = useOperationEvents(opId);
  const liveStatus = events.status;
  const terminal = isTerminal(liveStatus);

  // Détail (paramètres, collections, rapport, sauvegarde) : rechargé quand l'opération se termine.
  const detail = useAsyncQuery<OperationDetail>(`op-detail:${opId}:${terminal ? 'final' : 'live'}`, (signal) =>
    operationsApi.detail(opId, { signal }),
  );

  const op: (Operation & { params?: Record<string, unknown> }) | null = useMemo(() => {
    const base = detail.data?.operation ?? null;
    const live = events.operation;
    if (!base && !live) return null;
    if (!base) return live;
    if (!live) return base;
    return { ...base, ...live, params: base.params, durationMs: live.durationMs ?? base.durationMs };
  }, [detail.data, events.operation]);

  const status = liveStatus ?? op?.status ?? null;
  const done = isTerminal(status);
  const logs = useOperationLogs(opId, events.logs, events.operation !== null || detail.status === 'success');

  // Fin d'opération : journal complet et notification de la page.
  const finishedFor = useRef<string | null>(null);
  const finalDetail = done && detail.status === 'success' && isTerminal(detail.data.operation.status) ? detail.data : null;
  const { reload: reloadLogs } = logs;
  useEffect(() => {
    if (!finalDetail || finishedFor.current === opId) return;
    finishedFor.current = opId;
    reloadLogs();
    onFinished?.(finalDetail);
  }, [finalDetail, opId, onFinished, reloadLogs]);

  const now = useNow(1000, !done && status === 'running');

  if (!op) {
    // Introuvable : statut HTTP 404 (flux d'événements) ou code NOT_FOUND / 404 (détail).
    const detailNotFound = detail.status === 'error' && isNotFoundError(detail.error);
    if (events.notFound || (detailNotFound && !events.operation)) {
      return <ErrorState error={new Error('Cette opération n’existe pas ou a été retirée de l’historique.')} title="Opération introuvable" />;
    }
    if (detail.status === 'error' && !events.operation) {
      return <ErrorState error={detail.error} title="Impossible de charger cette opération" onRetry={detail.reload} />;
    }
    return <CardSkeleton />;
  }

  const progress = events.progress ?? detail.data?.progress ?? null;
  // Après rechargement d'une opération terminée, la progression n'est plus en mémoire :
  // les collections enregistrées en base prennent le relais (aucune valeur inventée).
  const collectionRows: CollectionProgress[] =
    progress && progress.collections.length > 0
      ? progress.collections
      : (detail.data?.collections ?? []).map((c) => ({
          ns: c.targetNs ?? c.sourceNs,
          docsDone: c.docsDone,
          docsTotal: c.docsTotal,
          status: c.status,
        }));
  const report = detail.data?.report ?? null;
  const steps = stepStates({
    type: op.type,
    phases: phasesFor(op.type, op.params),
    status,
    livePhase: events.phase,
    storedPhase: op.phase,
  });

  const verification = report?.kind === 'verification' ? (report.data as VerificationReport | null) : null;
  const compareReport = report?.kind === 'compare' ? (report.data as CompareReport | null) : null;
  const destCheck = verification?.checks.find((c: CheckResult) => c.id === 'destination.state');
  const warnings = dedupeWarnings(events.warnings, verification);

  return (
    <div className="space-y-6" data-testid="operation-progress" data-status={status ?? ''}>
      <ProgressCard
        op={op}
        status={status}
        events={events}
        progress={progress}
        steps={steps}
        elapsed={elapsedMs(op, now) ?? progress?.elapsedMs ?? null}
        done={done}
      />

      {warnings.map((w) => (
        <OperationWarning key={w.code + w.message} code={w.code} message={w.message} />
      ))}

      {done && op.error && status !== 'cancelled' && (
        <Alert variant="destructive" data-testid="operation-error">
          <X />
          <AlertTitle>
            {status === 'interrupted' ? 'Interrompue' : 'Échouée'}&nbsp;: {op.error.code}
          </AlertTitle>
          <AlertDescription>
            <p>{op.error.message}</p>
          </AlertDescription>
        </Alert>
      )}
      {done && status === 'interrupted' && !op.error && (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertTitle>Interrompue</AlertTitle>
          <AlertDescription>
            <p>L’application s’est arrêtée pendant cette opération. Elle n’a pas été reprise.</p>
          </AlertDescription>
        </Alert>
      )}

      {(op.type === 'migration' || op.type === 'restore') && done && (
        <DestinationNotice
          state={events.destState ?? op.destState}
          type={op.type}
          destDb={op.destRef?.db}
          destConnectionId={op.destRef?.connectionId}
          detail={destCheck?.status === 'warn' ? destCheck.detail : undefined}
        />
      )}

      {done && detail.status === 'loading' && !finalDetail && <CardSkeleton />}

      {finalDetail?.backup && (op.type === 'migration' || op.type === 'backup' || op.type === 'import') && (
        <BackupCreated backup={finalDetail.backup} preTransfer={op.type === 'migration'} />
      )}

      {!hideReport && verification && report && (
        <VerificationReportView report={verification} actions={<ExportReportMenu reportId={report.id} />} />
      )}
      {!hideReport && compareReport && report && (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">Rapport de comparaison</h2>
            <ExportReportMenu reportId={report.id} />
          </div>
          <CompareReportBody report={compareReport} />
        </section>
      )}
      {finalDetail && renderResult?.(finalDetail)}

      {collectionRows.length > 0 && <CollectionsProgress collections={collectionRows} done={done} status={status} />}

      <LogViewer
        lines={logs.lines}
        live={!done && events.connected}
        hasMore={logs.hasMore}
        loading={logs.loading}
        error={logs.error}
        onLoadMore={logs.loadMore}
        onReload={logs.reload}
      />
    </div>
  );
}

function isNotFoundError(err: unknown): boolean {
  return err instanceof ApiClientError && (err.status === 404 || err.code === 'NOT_FOUND');
}

function dedupeWarnings(
  live: OperationEventsState['warnings'],
  verification: VerificationReport | null,
): { code: string; message: string }[] {
  const out = new Map<string, { code: string; message: string }>();
  for (const w of live) if (!out.has(w.code)) out.set(w.code, { code: w.code, message: w.message });
  // Après rechargement, les avertissements ne sont plus rejoués : ils sont relus dans le rapport.
  if (verification && verification.sourceUnchanged === 'changed' && !out.has('SOURCE_WRITES_DETECTED')) {
    const c = verification.checks.find((x) => x.id === 'source.unchanged');
    out.set('SOURCE_WRITES_DETECTED', { code: 'SOURCE_WRITES_DETECTED', message: c?.detail ?? 'La source a changé pendant l’opération.' });
  }
  return [...out.values()];
}

function ProgressCard({
  op,
  status,
  events,
  progress,
  steps,
  elapsed,
  done,
}: {
  op: Operation;
  status: Operation['status'] | null;
  events: OperationEventsState;
  progress: ProgressState | null;
  steps: StepView[];
  elapsed: number | null;
  done: boolean;
}) {
  const activeIndex = steps.findIndex((s) => s.state === 'active');
  const stopIndex = steps.findIndex((s) => s.state === 'failed' || s.state === 'cancelled');
  const stoppedAt = stopIndex >= 0 ? { index: stopIndex, label: (steps[stopIndex] as StepView).label } : null;
  const active = activeIndex >= 0 ? steps[activeIndex] : null;
  const currentCollections = done ? [] : (progress?.collections.filter((c) => c.status === 'running') ?? []);
  const fraction = progress?.phaseFraction ?? null;
  const showBar = !done && (status === 'running' || status === 'cancelling' || status === 'queued');
  const docsTotal = progress?.docsTotal ?? null;
  const bytesTotal = progress?.bytesTotal ?? null;
  const etaMs = displayedEtaMs(progress?.etaMs);

  return (
    <section className="rounded-lg border bg-card" aria-labelledby="progress-title">
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
        <h2 id="progress-title" className="sr-only">
          Progression
        </h2>
        {status && <OperationStatusBadge status={status} />}
        <p className="min-w-0 flex-1 truncate text-sm" aria-live="polite">
          {status === 'queued'
            ? 'En attente d’une place libre (une autre opération utilise les mêmes ressources).'
            : active
              ? (
                <>
                  <span className="text-muted-foreground">
                    Étape {activeIndex + 1} sur {steps.length}
                  </span>{' '}
                  <span className="font-medium">{active.label}</span>
                </>
              )
              : done
                ? `Terminée le ${formatDateTime(op.endedAt ?? null)}`
                : status === 'running'
                  ? 'Démarrage…'
                  : ''}
        </p>
        {!done && !events.connected && events.operation !== null && (
          <span className="inline-flex items-center gap-1 text-xs text-warning" role="status">
            <WifiOff className="size-3.5" aria-hidden /> Reconnexion…
          </span>
        )}
        <CancelOperationButton opId={op.id} type={op.type} status={status} />
      </div>

      <div className="space-y-5 px-4 py-4">
        {showBar && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{active ? `${active.label}` : 'Progression'}</span>
              <span className="tabular-nums">{fraction === null ? 'Progression non communiquée pour cette étape' : formatPercent(fraction)}</span>
            </div>
            <Progress value={fraction === null ? null : fraction * 100} aria-label="Progression de l’étape en cours" />
          </div>
        )}

        <Stepper steps={steps} />
        {steps.length > 0 && steps.every((st) => st.state === 'unknown') && (
          <p className="text-xs text-muted-foreground">
            L’étape atteinte n’a pas été enregistrée pour cette opération ; voir le rapport et le journal ci-dessous.
          </p>
        )}
        {done && status !== 'succeeded' && stoppedAt && (
          <p className="text-xs text-muted-foreground" data-testid="stopped-step">
            {status === 'cancelled' ? 'Annulée' : status === 'interrupted' ? 'Interrompue' : 'Échouée'} pendant l’étape{' '}
            {stoppedAt.index + 1} sur {steps.length}&nbsp;: <span className="font-medium text-foreground">{stoppedAt.label}</span>.
          </p>
        )}

        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3 lg:grid-cols-5">
          <Stat label="Documents">
            {formatNumber(progress?.docsDone ?? null)}
            {docsTotal !== null && <span className="text-muted-foreground"> / {formatNumber(docsTotal)}</span>}
          </Stat>
          <Stat label="Volume">
            {progress && progress.bytesDone > 0 ? formatBytes(displayedBytes(progress.bytesDone, bytesTotal)) : '—'}
            {bytesTotal !== null && <span className="text-muted-foreground"> / {formatBytes(bytesTotal)}</span>}
          </Stat>
          <Stat label="Écoulé">{formatDuration(elapsed)}</Stat>
          <Stat label="Restant">
            {done ? '—' : etaMs !== null ? formatEta(etaMs) : <span className="text-muted-foreground">Pas encore connu</span>}
          </Stat>
          <Stat label="Collection en cours">
            {currentCollections.length === 0 ? (
              '—'
            ) : (
              <span className="block truncate font-mono text-[13px]" title={currentCollections.map((c) => c.ns).join(', ')}>
                {currentCollections.map((c) => c.ns).join(', ')}
              </span>
            )}
          </Stat>
        </dl>
      </div>
    </section>
  );
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 font-medium tabular-nums">{children}</dd>
    </div>
  );
}

const STEP_ICON: Record<StepView['state'], { icon: typeof Check; className: string; label: string }> = {
  done: { icon: Check, className: 'border-primary bg-primary text-primary-foreground', label: 'terminée' },
  active: { icon: Loader2, className: 'border-primary text-primary', label: 'en cours' },
  failed: { icon: X, className: 'border-destructive bg-destructive text-white', label: 'échouée' },
  cancelled: { icon: CircleSlash, className: 'border-muted-foreground text-muted-foreground', label: 'annulée' },
  pending: { icon: CircleDashed, className: 'border-border text-muted-foreground', label: 'à venir' },
  skipped: { icon: CircleSlash, className: 'border-border text-muted-foreground/60', label: 'non effectuée' },
  unknown: { icon: CircleDashed, className: 'border-border text-muted-foreground/60', label: 'non enregistrée' },
};

function Stepper({ steps }: { steps: StepView[] }) {
  return (
    <ol className="grid gap-2 sm:flex sm:flex-wrap sm:gap-x-4" aria-label="Étapes">
      {steps.map((s, i) => {
        const meta = STEP_ICON[s.state];
        const Icon = meta.icon;
        return (
          <li key={s.name} className="flex min-w-0 items-center gap-2 text-sm" data-step={s.name} data-state={s.state}>
            <span className={cn('flex size-5 shrink-0 items-center justify-center rounded-full border', meta.className)}>
              <Icon className={cn('size-3', s.state === 'active' && 'animate-spin')} aria-hidden />
            </span>
            <span className={cn('truncate', s.state === 'active' ? 'font-medium' : s.state === 'done' ? '' : 'text-muted-foreground')}>
              <span className="sr-only">
                Étape {i + 1} ({meta.label})&nbsp;:{' '}
              </span>
              {s.label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function CollectionsProgress({
  collections,
  done,
  status,
}: {
  collections: CollectionProgress[];
  done: boolean;
  status: OperationStatus | null;
}) {
  return (
    <section className="space-y-2" aria-labelledby="collections-progress-title">
      <h2 id="collections-progress-title" className="text-sm font-semibold">
        Collections
      </h2>
      <div className="overflow-hidden rounded-lg border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Espace de noms</TableHead>
              <TableHead className="w-[40%]">Progression</TableHead>
              <TableHead className="text-right">Documents</TableHead>
              <TableHead className="text-right">Statut</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {collections.map((c) => {
              const frac = c.docsTotal ? Math.min(1, c.docsDone / c.docsTotal) : null;
              const view = collectionStatusView(c.status, status);
              return (
                <TableRow key={c.ns} data-ns={c.ns}>
                  <TableCell className="max-w-[16rem] truncate font-mono text-[13px]">{c.ns}</TableCell>
                  <TableCell>
                    {c.status === 'done' ? (
                      <Progress value={100} aria-label={`${c.ns} terminée`} />
                    ) : c.status === 'running' && !done ? (
                      <Progress value={frac === null ? null : frac * 100} aria-label={`Progression de ${c.ns}`} />
                    ) : (
                      <Progress value={frac === null ? 0 : frac * 100} className="opacity-50" aria-label={`Progression de ${c.ns}`} />
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatNumber(c.docsDone)}
                    {c.docsTotal !== null && <span className="text-muted-foreground"> / {formatNumber(c.docsTotal)}</span>}
                  </TableCell>
                  <TableCell className="text-right">
                    <Badge variant={view.tone} data-collection-status={c.status}>
                      {view.label}
                    </Badge>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}

function BackupCreated({ backup, preTransfer }: { backup: NonNullable<OperationDetail['backup']>; preTransfer: boolean }) {
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-lg border bg-card px-4 py-3" data-testid="backup-created">
      <span className="flex size-8 items-center justify-center rounded-md border bg-background text-muted-foreground">
        <Archive className="size-4" aria-hidden />
      </span>
      <div className="min-w-0 flex-1 basis-56">
        <p className="text-sm font-medium">{preTransfer ? 'Sauvegarde de la source avant transfert' : 'Archive de sauvegarde'}</p>
        <p className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <span>{formatBytes(backup.sizeBytes)}</span>
          <span aria-hidden>·</span>
          <span className="truncate font-mono">SHA-256 {backup.sha256.slice(0, 16)}…</span>
          <CopyButton value={backup.sha256} label="Copier le SHA-256" />
        </p>
      </div>
      <Button asChild variant="outline" size="sm">
        <Link href={`/backups?highlight=${encodeURIComponent(backup.id)}`}>Ouvrir dans Sauvegardes</Link>
      </Button>
    </section>
  );
}
