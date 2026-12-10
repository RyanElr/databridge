import { Ban, CheckCircle2 } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatBytes, formatDateTime, formatNumber, plural } from '@/lib/client/format';
import { collectionTypeLabel, countChecks } from '@/lib/client/operationModel';
import type { DryRunReport } from '@/server/types';
import { CheckList, CheckSummary } from './CheckList';

/** Résultat réel d'un contrôle à blanc : blocages, contrôles, tailles, versions, collections. */
export function DryRunView({ report, actions }: { report: DryRunReport; actions?: React.ReactNode }) {
  const counts = countChecks(report.checks);
  const diskShort = report.freeDiskBytes >= 0 && report.estimatedBytes > report.freeDiskBytes;
  return (
    <div className="space-y-5" data-testid="dry-run-report" data-blocking={String(report.blocking)}>
      {report.blocking ? (
        <Alert variant="destructive">
          <Ban />
          <AlertTitle>
            Bloqué&nbsp;: {counts.fail} {plural(counts.fail, 'contrôle échoué', 'contrôles échoués')}
          </AlertTitle>
          <AlertDescription>
            <p>Rien ne sera écrit tant que chaque contrôle échoué n’est pas résolu. Corriger la cause, puis relancer la simulation.</p>
          </AlertDescription>
        </Alert>
      ) : (
        <Alert variant="success">
          <CheckCircle2 />
          <AlertTitle>Prêt{counts.warn > 0 ? `, avec ${counts.warn} ${plural(counts.warn, 'avertissement')}` : ''}</AlertTitle>
          <AlertDescription>
            <p>
              Aucun problème bloquant n’a été trouvé.
              {counts.warn > 0 ? ' Examiner les avertissements ci-dessous avant de continuer.' : ''}
            </p>
          </AlertDescription>
        </Alert>
      )}

      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-3 lg:grid-cols-6">
        {[
          ['size', 'Taille estimée', formatBytes(report.estimatedBytes)],
          ['disk', 'Espace disque libre', report.freeDiskBytes >= 0 ? formatBytes(report.freeDiskBytes) : '—'],
          ['source', 'Version source', report.sourceVersion || '—'],
          ['dest', 'Version destination', report.destVersion || '—'],
          ['tools', 'Version des outils', report.toolsVersion || '—'],
          ['checked', 'Contrôlé le', formatDateTime(report.createdAt)],
        ].map(([key, label, value]) => (
          <div key={key} className="bg-card px-4 py-3">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className={`mt-1 truncate text-sm font-semibold tabular-nums ${key === 'disk' && diskShort ? 'text-destructive' : ''}`}>{value}</dd>
          </div>
        ))}
      </dl>

      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Contrôles</h3>
          <div className="flex items-center gap-3">
            <CheckSummary checks={report.checks} />
            {actions}
          </div>
        </div>
        <CheckList checks={report.checks} sort />
      </section>

      {report.collections.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Collections à copier ({formatNumber(report.collections.length)})</h3>
          <div className="max-h-80 overflow-auto rounded-lg border bg-card">
            <Table>
              <TableHeader className="sticky top-0 bg-card">
                <TableRow className="hover:bg-transparent">
                  <TableHead>Source</TableHead>
                  <TableHead>Cible</TableHead>
                  <TableHead className="text-right">Documents</TableHead>
                  <TableHead className="text-right">Taille des données</TableHead>
                  <TableHead className="text-right">Index</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {report.collections.map((c) => (
                  <TableRow key={c.source}>
                    <TableCell className="max-w-[16rem] truncate font-mono text-[13px]">
                      {c.source}
                      {c.type !== 'collection' && (
                        <Badge variant="secondary" className="ml-2">
                          {collectionTypeLabel(c.type)}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="max-w-[16rem] truncate font-mono text-[13px] text-muted-foreground">{c.target}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(c.count)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatBytes(c.dataSize)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(c.indexes)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </section>
      )}
    </div>
  );
}
