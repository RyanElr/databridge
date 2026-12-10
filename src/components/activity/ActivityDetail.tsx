'use client';

import Link from 'next/link';
import { ExternalLink } from 'lucide-react';
import { CopyButton } from '@/components/common/CopyButton';
import { KeyValue, KeyValueList } from '@/components/common/KeyValue';
import { connectionName } from '@/components/operations/DbRefLabel';
import { ExportReportMenu } from '@/components/operations/ExportReportMenu';
import { OperationHeader } from '@/components/operations/OperationHeader';
import { OperationProgress } from '@/components/operations/OperationProgress';
import { DestStateBadge, OperationStatusBadge } from '@/components/operations/StatusBadge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { formatBytes, formatDateTime, formatDuration, formatNumber } from '@/lib/client/format';
import { useAsyncQuery } from '@/lib/client/hooks';
import { collectionsLabel, isTerminal, TYPE_LABELS } from '@/lib/client/operationModel';
import { operationsApi, type OperationDetail } from '@/lib/client/operations';
import { useConnections } from '@/lib/client/useShared';
import type { DbRef } from '@/server/types';

const REPORT_KIND: Record<string, string> = { dryrun: 'Simulation', verification: 'Vérification', compare: 'Comparaison' };

/** Résultat enregistré d'un rapport (codes du serveur -> libellés). */
const REPORT_RESULT: Record<string, string> = {
  passed: 'réussie',
  failed: 'échouée',
  not_run: 'non effectuée',
  ready: 'prête',
  blocked: 'bloquée',
  identical: 'identiques',
  different: 'différentes',
  unverified: 'non vérifié',
};

/** Niveaux de vérification / comparaison (codes -> libellés). */
const LEVEL_LABEL: Record<string, string> = { quick: 'Rapide', hash: 'Empreinte (dbHash)', deep: 'Approfondie' };

/** Paramètres non sensibles affichables (niveau, réglages…), jamais d'identifiant de secret. */
const PARAM_LABELS: Record<string, string> = {
  verify: 'Niveau de vérification',
  level: 'Niveau de comparaison',
  fieldPaths: 'Chemins des champs enregistrés',
  sampleLimit: 'Limite d’exemples',
  archiveDb: 'Base de l’archive',
  declaredBytes: 'Taille d’envoi déclarée',
};

function paramValue(key: string, v: unknown): string {
  if (key === 'declaredBytes' && typeof v === 'number') return formatBytes(v);
  if ((key === 'verify' || key === 'level') && typeof v === 'string') return LEVEL_LABEL[v] ?? v;
  if (typeof v === 'boolean') return v ? 'Oui' : 'Non';
  if (typeof v === 'number') return formatNumber(v);
  if (typeof v === 'string') return v;
  return '—';
}

export function ActivityDetail({ opId }: { opId: string }) {
  const { byId } = useConnections();
  // Récapitulatif : rechargé à la fin de l'opération (OperationProgress notifie).
  const detail = useAsyncQuery<OperationDetail>(`activity-detail:${opId}`, (signal) => operationsApi.detail(opId, { signal }));
  const d = detail.data;
  const op = d?.operation;

  const refRow = (label: string, ref: DbRef | undefined) =>
    ref ? (
      <KeyValue label={label}>
        <span className="font-mono text-[13px]">{ref.db}</span>
        <span className="text-muted-foreground"> sur {connectionName(ref.connectionId, byId)}</span>
        <span className="block text-xs text-muted-foreground" title={ref.collections?.join(', ')}>
          {collectionsLabel(ref.collections)}
          {ref.collections && ref.collections.length <= 8 ? ` : ${ref.collections.join(', ')}` : ''}
        </span>
      </KeyValue>
    ) : null;

  const pageLink =
    op?.type === 'migration'
      ? { href: `/migrations/${encodeURIComponent(opId)}`, label: 'Ouvrir la page de la migration' }
      : op?.type === 'compare'
        ? { href: `/compare/${encodeURIComponent(opId)}`, label: 'Ouvrir le rapport de comparaison' }
        : op?.type === 'restore'
          ? { href: `/restore?op=${encodeURIComponent(opId)}`, label: 'Ouvrir dans Restauration' }
          : op?.type === 'backup'
            ? { href: `/backups?op=${encodeURIComponent(opId)}`, label: 'Ouvrir dans Sauvegardes' }
            : null;

  const params = op ? Object.entries(op.params).filter(([k]) => k in PARAM_LABELS) : [];

  return (
    <>
      <OperationHeader
        opId={opId}
        back={{ href: '/activity', label: 'Activité' }}
        labels={op?.type === 'compare' ? { source: 'Base A', destination: 'Base B' } : undefined}
        actions={
          pageLink && (
            <Button asChild variant="outline" size="sm">
              <Link href={pageLink.href}>
                <ExternalLink /> {pageLink.label}
              </Link>
            </Button>
          )
        }
      />

      {op && d && (
        <div className="mb-8 grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
          <section className="rounded-lg border bg-card p-4 sm:p-5" aria-labelledby="summary-title">
            <h2 id="summary-title" className="mb-4 text-sm font-semibold">
              Récapitulatif
            </h2>
            <KeyValueList>
              <KeyValue label="Identifiant">
                <span className="inline-flex items-center gap-1 font-mono text-xs">
                  {op.id}
                  <CopyButton value={op.id} label="Copier l’identifiant de l’opération" />
                </span>
              </KeyValue>
              <KeyValue label="Type">{TYPE_LABELS[op.type]}</KeyValue>
              <KeyValue label="Statut">
                <span className="flex flex-wrap items-center gap-2">
                  <OperationStatusBadge status={op.status} />
                  {op.destState !== 'not_applicable' && (
                    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                      destination <DestStateBadge state={op.destState} />
                    </span>
                  )}
                </span>
              </KeyValue>
              {refRow(op.type === 'compare' ? 'Base A' : 'Source', op.sourceRef)}
              {refRow(op.type === 'compare' ? 'Base B' : 'Destination', op.destRef)}
              <KeyValue label="Créée le">{formatDateTime(op.createdAt)}</KeyValue>
              <KeyValue label="Démarrée le">{formatDateTime(op.startedAt ?? null)}</KeyValue>
              <KeyValue label="Terminée le">{formatDateTime(op.endedAt ?? null)}</KeyValue>
              <KeyValue label="Durée">{formatDuration(op.durationMs ?? null)}</KeyValue>
              <KeyValue label="Documents">{op.docsDone > 0 ? formatNumber(op.docsDone) : '—'}</KeyValue>
              <KeyValue label="Volume">{op.bytesDone > 0 ? formatBytes(op.bytesDone) : '—'}</KeyValue>
              <KeyValue label="Collections">{d.collections.length > 0 ? formatNumber(d.collections.length) : '—'}</KeyValue>
              {params.map(([k, v]) => (
                <KeyValue key={k} label={PARAM_LABELS[k]}>
                  {paramValue(k, v)}
                </KeyValue>
              ))}
              {op.error && (
                <KeyValue label="Erreur">
                  <span className="text-destructive">
                    <span className="font-mono text-xs">{op.error.code}</span> — {op.error.message}
                  </span>
                </KeyValue>
              )}
              <KeyValue label="Entrées du journal">{formatNumber(d.logCount)}</KeyValue>
            </KeyValueList>
          </section>

          <section className="space-y-3 rounded-lg border bg-card p-4 sm:p-5" aria-labelledby="reports-title">
            <h2 id="reports-title" className="text-sm font-semibold">
              Rapports
            </h2>
            {d.reports.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {isTerminal(op.status) ? 'Aucun rapport n’a été enregistré pour cette opération.' : 'Les rapports apparaissent à la fin de l’opération.'}
              </p>
            ) : (
              <ul className="space-y-2">
                {d.reports.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{REPORT_KIND[r.kind] ?? r.kind}</p>
                      <p className="text-xs text-muted-foreground">
                        {r.result && (
                          <Badge variant="outline" className="mr-1.5" data-report-result={r.result}>
                            {REPORT_RESULT[r.result] ?? r.result}
                          </Badge>
                        )}
                        {formatDateTime(r.createdAt)}
                      </p>
                    </div>
                    <ExportReportMenu reportId={r.id} label="Exporter" />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      <OperationProgress key={opId} opId={opId} onFinished={() => detail.reload()} />
    </>
  );
}
