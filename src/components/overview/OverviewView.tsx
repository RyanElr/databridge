'use client';

import { useState } from 'react';
import Link from 'next/link';
import {
  Activity,
  Archive,
  ArrowLeftRight,
  ArrowRight,
  Cable,
  Database,
  HardDriveDownload,
  Loader2,
  Radar,
  RotateCw,
  Wrench,
} from 'lucide-react';
import { EmptyState } from '@/components/common/EmptyState';
import { ErrorState } from '@/components/common/ErrorState';
import { PageHeader } from '@/components/common/Page';
import { CardSkeleton } from '@/components/common/Skeletons';
import { ToolsMissingBanner } from '@/components/common/ToolsMissingBanner';
import { connectionName, RefPair } from '@/components/operations/DbRefLabel';
import { operationHref } from '@/components/operations/OperationsTable';
import { OperationStatusBadge, TypeBadge } from '@/components/operations/StatusBadge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { errorMessage } from '@/lib/client/api';
import { countLabel, formatBytes, formatNumber, formatRelative, plural, UNKNOWN } from '@/lib/client/format';
import { backupStatusLabel, toolStatusLabel } from '@/lib/client/operationModel';
import { useApiQuery, useAsyncQuery, useSubmit } from '@/lib/client/hooks';
import { dashboardApi, type DashboardStats } from '@/lib/client/operations';
import { useConnections } from '@/lib/client/useShared';
import type { ToolsPayload } from '@/lib/system';
import { cn } from '@/lib/utils';

const STEPS = [
  { href: '/connections', icon: Cable, title: 'Ajouter une connexion', description: 'Enregistrer un serveur MongoDB et le tester avant l’enregistrement.' },
  {
    href: '/settings#tools',
    icon: Wrench,
    title: 'Vérifier les outils MongoDB',
    description: 'mongodump et mongorestore sont nécessaires aux migrations, sauvegardes et restaurations.',
  },
  {
    href: '/migrations/new',
    icon: ArrowLeftRight,
    title: 'Lancer une migration',
    description: 'Copier une base dans une nouvelle, avec une simulation et un rapport de vérification.',
  },
] as const;

/** Tableau de bord : uniquement des chiffres RÉELS de `/api/dashboard/stats`. */
export function OverviewView() {
  const stats = useAsyncQuery<DashboardStats>('dashboard-stats', (signal) => dashboardApi.stats(false, { signal }));
  const tools = useApiQuery<ToolsPayload>('/api/system/tools');
  const { byId } = useConnections();
  const [probe, setProbe] = useState<DashboardStats | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const probing = useSubmit();

  const runProbe = async () => {
    setProbeError(null);
    try {
      const res = await probing.run(() => dashboardApi.stats(true));
      if (res) setProbe(res);
    } catch (err) {
      setProbeError(errorMessage(err));
    }
  };

  const s = stats.data;
  const noConnections = s?.connections.total === 0;
  const accessible = probe?.accessibleDatabases ?? null;

  return (
    <>
      <PageHeader
        title="Vue d’ensemble"
        description="Migrer, sauvegarder et comparer des bases MongoDB depuis cet ordinateur."
        actions={
          <Button variant="outline" size="icon" onClick={stats.reload} aria-label="Actualiser" disabled={stats.status === 'loading'}>
            <RotateCw className={cn(stats.status === 'loading' && s && 'animate-spin')} />
          </Button>
        }
      />
      <ToolsMissingBanner className="mb-6" />

      {stats.status === 'error' && <ErrorState error={stats.error} title="Impossible de charger les statistiques" onRetry={stats.reload} className="mb-6" />}

      {!s ? (
        stats.status !== 'error' && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <CardSkeleton key={i} />
            ))}
          </div>
        )
      ) : (
        <div className="space-y-8">
          {noConnections && (
            <section aria-labelledby="getting-started">
              <h2 id="getting-started" className="mb-3 text-sm font-medium text-muted-foreground">
                Pour commencer
              </h2>
              <ol className="grid gap-3 md:grid-cols-3">
                {STEPS.map((step, i) => (
                  <li key={step.href}>
                    <Link
                      href={step.href}
                      className="group flex h-full flex-col gap-3 rounded-lg border bg-card p-4 transition-colors outline-none hover:border-primary/40 hover:bg-accent/40 focus-visible:ring-[3px] focus-visible:ring-ring/40"
                    >
                      <div className="flex items-center justify-between">
                        <span className="flex size-8 items-center justify-center rounded-md border bg-background text-muted-foreground transition-colors group-hover:text-primary">
                          <step.icon className="size-4" aria-hidden />
                        </span>
                        <span className="font-mono text-xs text-muted-foreground">{String(i + 1).padStart(2, '0')}</span>
                      </div>
                      <div className="space-y-1">
                        <h3 className="flex items-center gap-1.5 text-sm font-medium">
                          {step.title}
                          <ArrowRight className="size-3.5 -translate-x-1 opacity-0 transition-all group-hover:translate-x-0 group-hover:opacity-100" aria-hidden />
                        </h3>
                        <p className="text-sm text-muted-foreground">{step.description}</p>
                      </div>
                    </Link>
                  </li>
                ))}
              </ol>
            </section>
          )}

          <section aria-label="Statistiques" className="grid gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-2 lg:grid-cols-4" data-testid="stats">
            <StatTile icon={Cable} label="Connexions enregistrées" value={formatNumber(s.connections.total)} href="/connections" />
            <StatTile
              icon={Database}
              label="Bases accessibles"
              value={accessible === null ? UNKNOWN : formatNumber(accessible)}
              hint={
                probe
                  ? `Vérifié ${formatRelative(probe.databasesProbe?.probedAt ?? null)}${probe.accessibleDatabasesPartial ? ' · certaines connexions n’ont pas répondu' : ''}`
                  : 'Inconnu tant que non vérifié'
              }
              action={
                <Button variant="outline" size="sm" onClick={() => void runProbe()} disabled={probing.pending || s.connections.total === 0} data-testid="probe-databases">
                  {probing.pending ? <Loader2 className="animate-spin" /> : <Radar />}
                  {probe ? 'Vérifier de nouveau' : 'Vérifier maintenant'}
                </Button>
              }
            />
            <StatTile
              icon={ArrowLeftRight}
              label="Migrations"
              value={
                <span>
                  <span className={s.migrations.succeeded > 0 ? 'text-success' : ''}>{formatNumber(s.migrations.succeeded)}</span>
                  <span className="text-muted-foreground"> / </span>
                  <span className={s.migrations.failed > 0 ? 'text-destructive' : ''}>{formatNumber(s.migrations.failed)}</span>
                </span>
              }
              hint={`réussies / échouées${s.migrations.cancelled ? ` · ${s.migrations.cancelled} ${plural(s.migrations.cancelled, 'annulée')}` : ''}${s.migrations.running ? ` · ${s.migrations.running} en cours` : ''}`}
              href="/migrations"
            />
            <StatTile
              icon={HardDriveDownload}
              label="Total transféré"
              value={s.transferred.operations === 0 ? UNKNOWN : formatBytes(s.transferred.bytes)}
              hint={
                s.transferred.operations === 0
                  ? 'Aucune migration ni restauration réussie pour l’instant'
                  : `${countLabel(s.transferred.documents, 'document')} · ${s.transferred.operations} ${plural(s.transferred.operations, 'migration ou restauration réussie', 'migrations et restaurations réussies')}`
              }
            />
          </section>

          {probe?.databasesProbe && (
            <section className="rounded-lg border bg-card p-4" aria-label="Bases par connexion">
              <ul className="divide-y text-sm">
                {probe.databasesProbe.connections.map((c) => (
                  <li key={c.id} className="flex items-center justify-between gap-3 py-2">
                    <span className="truncate">{c.name}</span>
                    {c.reachable ? (
                      <span className="tabular-nums">{formatNumber(c.databases)} {plural(c.databases ?? 2, 'base')}</span>
                    ) : (
                      <span className="truncate text-xs text-destructive" title={c.error}>
                        Injoignable{c.error ? ` : ${c.error}` : ''}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {probeError && <ErrorState error={new Error(probeError)} title="Impossible de vérifier les bases" />}

          <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]">
            <section className="space-y-3" aria-labelledby="recent-title">
              <div className="flex h-8 items-center justify-between">
                <h2 id="recent-title" className="text-sm font-semibold">
                  Activité récente
                </h2>
                <Button asChild variant="ghost" size="sm">
                  <Link href="/activity">
                    Tout afficher <ArrowRight />
                  </Link>
                </Button>
              </div>
              {s.recentActivity.length === 0 ? (
                <EmptyState icon={Activity} title="Aucune activité pour l’instant" description="Les opérations lancées apparaîtront ici." compact />
              ) : (
                <ul className="divide-y overflow-hidden rounded-lg border bg-card">
                  {s.recentActivity.map((op) => (
                    <li key={op.id}>
                      <Link
                        href={operationHref(op)}
                        className="flex flex-wrap items-center gap-3 px-4 py-2.5 transition-colors outline-none hover:bg-muted/30 focus-visible:bg-muted/40"
                      >
                        <OperationStatusBadge status={op.status} />
                        <TypeBadge type={op.type} />
                        <RefPair source={op.sourceRef} destination={op.destRef} byId={byId} className="min-w-0 flex-1" />
                        <span className="text-xs text-muted-foreground">{formatRelative(op.startedAt ?? op.createdAt)}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <div className="space-y-6">
              <section className="space-y-3" aria-labelledby="backups-title">
                <div className="flex h-8 items-center justify-between">
                  <h2 id="backups-title" className="text-sm font-semibold">
                    Dernières sauvegardes
                  </h2>
                  <span className="text-xs text-muted-foreground">
                    {formatNumber(s.backups.total)} · {formatBytes(s.backups.totalSizeBytes)}
                  </span>
                </div>
                {s.backups.latest.length === 0 ? (
                  <EmptyState icon={Archive} title="Aucune sauvegarde pour l’instant" description="Les sauvegardes et les archives d’avant migration apparaissent ici." compact />
                ) : (
                  <ul className="divide-y overflow-hidden rounded-lg border bg-card">
                    {s.backups.latest.map((b) => (
                      <li key={b.id}>
                        <Link
                          href={`/backups?highlight=${encodeURIComponent(b.id)}`}
                          className="flex items-center gap-3 px-4 py-2.5 transition-colors outline-none hover:bg-muted/30 focus-visible:bg-muted/40"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-mono text-[13px]">{b.db}</p>
                            <p className="truncate text-xs text-muted-foreground">
                              {b.connectionId ? connectionName(b.connectionId, byId) : 'Importée'} · {formatRelative(b.createdAt)}
                            </p>
                          </div>
                          <span className="text-xs tabular-nums text-muted-foreground">{formatBytes(b.sizeBytes)}</span>
                          <Badge variant={b.status === 'ok' ? 'success' : 'destructive'} data-backup-status={b.status}>
                            {backupStatusLabel(b.status)}
                          </Badge>
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="space-y-3" aria-labelledby="tools-title">
                <div className="flex h-8 items-center justify-between">
                  <h2 id="tools-title" className="text-sm font-semibold">
                    Outils MongoDB
                  </h2>
                  <Button asChild variant="ghost" size="sm">
                    <Link href="/settings#tools">Réglages</Link>
                  </Button>
                </div>
                <div className="rounded-lg border bg-card">
                  {!tools.data ? (
                    tools.status === 'error' ? (
                      <p className="px-4 py-3 text-sm text-destructive">{errorMessage(tools.error)}</p>
                    ) : (
                      <p className="px-4 py-3 text-sm text-muted-foreground">Détection en cours…</p>
                    )
                  ) : tools.data.detection !== 'available' ? (
                    <p className="px-4 py-3 text-sm text-muted-foreground">Détection indisponible.</p>
                  ) : (
                    <ul className="divide-y">
                      {tools.data.tools.map((t) => (
                        <li key={t.name} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                          <span className="font-mono text-[13px]">{t.name}</span>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span tabIndex={0}>
                                <Badge variant={t.status === 'found' ? 'success' : t.status === 'outdated' ? 'warning' : 'destructive'}>
                                  {t.status === 'found' ? `v${t.version ?? '?'}` : toolStatusLabel(t.status)}
                                </Badge>
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>{t.path ?? t.message ?? toolStatusLabel(t.status)}</TooltipContent>
                          </Tooltip>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function StatTile({
  icon: Icon,
  label,
  value,
  hint,
  href,
  action,
}: {
  icon: typeof Cable;
  label: string;
  value: React.ReactNode;
  hint?: string;
  href?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 bg-card px-4 py-4" data-stat={label}>
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Icon className="size-3.5" aria-hidden /> {label}
        </p>
        {href && (
          <Link href={href} className="text-xs text-muted-foreground hover:text-foreground" aria-label={`Ouvrir ${label}`}>
            <ArrowRight className="size-3.5" />
          </Link>
        )}
      </div>
      <p className="text-2xl font-semibold tracking-tight tabular-nums">{value}</p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      {action && <div className="mt-auto pt-1">{action}</div>}
    </div>
  );
}
