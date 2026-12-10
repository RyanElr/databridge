'use client';

import { useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  Archive,
  ArchiveRestore,
  Download,
  Loader2,
  MoreHorizontal,
  Plus,
  RotateCw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { CopyButton } from '@/components/common/CopyButton';
import { EmptyState } from '@/components/common/EmptyState';
import { ErrorState } from '@/components/common/ErrorState';
import { PageHeader } from '@/components/common/Page';
import { TableSkeleton } from '@/components/common/Skeletons';
import { ToolsMissingBanner } from '@/components/common/ToolsMissingBanner';
import { TypedConfirmDialog } from '@/components/common/TypedConfirmDialog';
import { connectionName } from '@/components/operations/DbRefLabel';
import { OperationProgress } from '@/components/operations/OperationProgress';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { errorMessage } from '@/lib/client/api';
import { formatBytes, formatDateTime, formatDuration, formatRelative } from '@/lib/client/format';
import { useAsyncQuery } from '@/lib/client/hooks';
import { backupOriginLabel, backupStatusLabel, collectionsLabel } from '@/lib/client/operationModel';
import { backupsApi, type BackupDTO, type VerifyResult } from '@/lib/client/operations';
import { downloadBackup } from '@/lib/client/transfer';
import { useConnections, useToolsReadiness } from '@/lib/client/useShared';
import { cn } from '@/lib/utils';
import { CreateBackupDialog } from './CreateBackupDialog';
import { ImportBackupDialog } from './ImportBackupDialog';
import { InspectionSummary } from './InspectionSummary';

type OriginFilter = 'all' | BackupDTO['origin'];


export function BackupsView() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const opId = params.get('op');
  const highlight = params.get('highlight');
  const [origin, setOrigin] = useState<OriginFilter>('all');
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [deleting, setDeleting] = useState<BackupDTO | null>(null);
  const [verifying, setVerifying] = useState<string | null>(null);
  const [verifyResult, setVerifyResult] = useState<{ backup: BackupDTO; result: VerifyResult } | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const { byId } = useConnections();
  const tools = useToolsReadiness();

  const query = useAsyncQuery<BackupDTO[]>(`backups:${origin}`, (signal) =>
    backupsApi.list({ origin: origin === 'all' ? undefined : origin, limit: 500 }, { signal }),
  );

  const setOp = (id: string | null) => {
    const sp = new URLSearchParams(params.toString());
    if (id) sp.set('op', id);
    else sp.delete('op');
    const qs = sp.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  const verify = async (b: BackupDTO) => {
    if (verifying) return;
    setVerifying(b.id);
    try {
      const result = await backupsApi.verify(b.id);
      setVerifyResult({ backup: b, result });
      query.reload();
    } catch (err) {
      toast.error('Échec de la vérification', { description: errorMessage(err) });
    } finally {
      setVerifying(null);
    }
  };

  const download = async (b: BackupDTO) => {
    if (downloading) return;
    setDownloading(b.id);
    try {
      await downloadBackup(b.id);
      toast.success('Téléchargement lancé', { description: b.fileName });
    } catch (err) {
      toast.error('Échec du téléchargement', { description: errorMessage(err) });
      query.reload();
    } finally {
      setDownloading(null);
    }
  };

  const list = query.data ?? [];

  return (
    <>
      <PageHeader
        title="Sauvegardes"
        description="Archives mongodump compressées, avec leur somme de contrôle SHA-256, conservées sur cet ordinateur. Supprimer une sauvegarde ne supprime que son fichier."
        actions={
          <>
            <Button variant="outline" size="icon" onClick={query.reload} aria-label="Actualiser" disabled={query.status === 'loading'}>
              <RotateCw className={cn(query.status === 'loading' && query.data !== null && 'animate-spin')} />
            </Button>
            <Button variant="outline" onClick={() => setImportOpen(true)} data-testid="import-backup">
              <Upload /> Importer une archive
            </Button>
            <Tooltip>
              <TooltipTrigger asChild>
                <span tabIndex={tools.ready === false ? 0 : -1}>
                  <Button onClick={() => setCreateOpen(true)} disabled={tools.ready === false} data-testid="new-backup">
                    <Plus /> Nouvelle sauvegarde
                  </Button>
                </span>
              </TooltipTrigger>
              {tools.ready === false && <TooltipContent>{tools.reason}</TooltipContent>}
            </Tooltip>
          </>
        }
      />
      <ToolsMissingBanner className="mb-6" />

      {opId && (
        <section className="mb-8 space-y-3" aria-label="Sauvegarde en cours">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">Opération de sauvegarde</h2>
            <div className="flex gap-2">
              <Button asChild variant="ghost" size="sm">
                <Link href={`/activity/${encodeURIComponent(opId)}`}>Ouvrir dans Activité</Link>
              </Button>
              <Button variant="ghost" size="icon-sm" onClick={() => setOp(null)} aria-label="Masquer l’opération">
                <X />
              </Button>
            </div>
          </div>
          <OperationProgress key={opId} opId={opId} onFinished={() => query.reload()} />
        </section>
      )}

      <div className="mb-3 flex items-center gap-2">
        <Select value={origin} onValueChange={(v) => setOrigin(v as OriginFilter)}>
          <SelectTrigger className="w-56" aria-label="Filtrer par origine" size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Toutes les origines</SelectItem>
            <SelectItem value="backup">Sauvegardes manuelles</SelectItem>
            <SelectItem value="migration">Avant migration</SelectItem>
            <SelectItem value="import">Importées</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {query.data === null ? (
        query.status === 'error' ? (
          <ErrorState error={query.error} title="Impossible de charger les sauvegardes" onRetry={query.reload} />
        ) : (
          <TableSkeleton rows={4} columns={6} />
        )
      ) : list.length === 0 ? (
        <EmptyState
          icon={Archive}
          title={origin === 'all' ? 'Aucune sauvegarde pour l’instant' : 'Aucune sauvegarde de cette origine'}
          description="Sauvegarder une base, ou importer une archive créée avec mongodump --archive --gzip. Chaque migration crée aussi une sauvegarde de sa source."
          action={
            <Button onClick={() => setCreateOpen(true)} disabled={tools.ready === false}>
              <Plus /> Nouvelle sauvegarde
            </Button>
          }
        />
      ) : (
        <div className="overflow-hidden rounded-lg border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Base</TableHead>
                <TableHead className="hidden lg:table-cell">Collections</TableHead>
                <TableHead className="text-right">Taille</TableHead>
                <TableHead className="hidden md:table-cell">SHA-256</TableHead>
                <TableHead>Créée</TableHead>
                <TableHead className="hidden text-right lg:table-cell">Durée</TableHead>
                <TableHead className="hidden sm:table-cell">Origine</TableHead>
                <TableHead>État</TableHead>
                <TableHead className="w-10">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.map((b) => (
                <TableRow key={b.id} data-backup-id={b.id} className={cn(highlight === b.id && 'bg-primary/5')}>
                  <TableCell className="max-w-[14rem]">
                    <span className="block truncate font-mono text-[13px]">{b.db}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {b.connectionId ? connectionName(b.connectionId, byId) : 'Fichier importé'}
                    </span>
                  </TableCell>
                  <TableCell className="hidden lg:table-cell" title={Array.isArray(b.collections) ? b.collections.join(', ') : undefined}>
                    {collectionsLabel(b.collections)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{formatBytes(b.sizeBytes)}</TableCell>
                  <TableCell className="hidden md:table-cell">
                    <span className="flex items-center gap-1">
                      <span className="font-mono text-xs text-muted-foreground" title={b.sha256}>
                        {b.sha256.slice(0, 12)}…
                      </span>
                      <CopyButton value={b.sha256} label="Copier le SHA-256" />
                    </span>
                  </TableCell>
                  <TableCell className="text-muted-foreground" title={formatDateTime(b.createdAt)}>
                    {formatRelative(b.createdAt)}
                  </TableCell>
                  <TableCell className="hidden text-right tabular-nums lg:table-cell">{formatDuration(b.durationMs)}</TableCell>
                  <TableCell className="hidden sm:table-cell">
                    {b.origin === 'migration' && b.opId ? (
                      <Link href={`/migrations/${encodeURIComponent(b.opId)}`} className="text-sm underline-offset-4 hover:underline">
                        {backupOriginLabel(b.origin)}
                      </Link>
                    ) : (
                      backupOriginLabel(b.origin)
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge variant={b.status === 'ok' ? 'success' : 'destructive'} data-backup-status={b.status}>
                      {backupStatusLabel(b.status)}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon-sm" aria-label={`Actions pour la sauvegarde de ${b.db}`} data-testid="backup-actions">
                          {verifying === b.id || downloading === b.id ? <Loader2 className="animate-spin" /> : <MoreHorizontal />}
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={() => void verify(b)} disabled={verifying !== null}>
                          <ShieldCheck /> Vérifier l’intégrité
                        </DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => void download(b)} disabled={downloading !== null || b.status === 'missing'}>
                          <Download /> Télécharger
                        </DropdownMenuItem>
                        <DropdownMenuItem asChild disabled={b.status !== 'ok'}>
                          <Link href={`/restore?backup=${encodeURIComponent(b.id)}`}>
                            <ArchiveRestore /> Restaurer…
                          </Link>
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(b)}>
                          <Trash2 /> Supprimer…
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <CreateBackupDialog open={createOpen} onOpenChange={setCreateOpen} onStarted={(id) => setOp(id)} />
      <ImportBackupDialog open={importOpen} onOpenChange={setImportOpen} onImported={query.reload} />

      {deleting && (
        <TypedConfirmDialog
          open
          onOpenChange={(o) => !o && setDeleting(null)}
          title="Supprimer le fichier de sauvegarde"
          description={
            <>
              L’archive <span className="font-mono text-foreground">{deleting.fileName}</span> ({formatBytes(deleting.sizeBytes)})
              sera définitivement supprimée de cet ordinateur. Aucune base MongoDB n’est modifiée.
            </>
          }
          expected={deleting.db}
          confirmLabel="Supprimer la sauvegarde"
          onConfirm={async (idempotencyKey) => {
            await backupsApi.remove(deleting.id, deleting.db, { idempotencyKey });
            toast.success('Sauvegarde supprimée', { description: deleting.fileName });
            query.reload();
          }}
        />
      )}

      <Dialog open={verifyResult !== null} onOpenChange={(o) => !o && setVerifyResult(null)}>
        <DialogContent className="sm:max-w-2xl">
          {verifyResult && <VerifyResultView backup={verifyResult.backup} result={verifyResult.result} />}
          <DialogFooter>
            <Button onClick={() => setVerifyResult(null)}>Fermer</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function VerifyResultView({ backup, result }: { backup: BackupDTO; result: VerifyResult }) {
  return (
    <div className="grid gap-4" data-testid="verify-result" data-status={result.status}>
      <DialogHeader>
        <DialogTitle>Intégrité de {backup.db}</DialogTitle>
        <DialogDescription>
          Contrôlée le {formatDateTime(result.checkedAt)} · <span className="font-mono">{backup.fileName}</span>
        </DialogDescription>
      </DialogHeader>
      <div className="flex items-center gap-2">
        <Badge variant={result.status === 'ok' ? 'success' : 'destructive'}>{backupStatusLabel(result.status)}</Badge>
        <span className="text-sm text-muted-foreground">
          {result.status === 'ok'
            ? 'Le fichier correspond à sa somme de contrôle enregistrée et sa structure est valide.'
            : 'Ne pas restaurer cette archive.'}
        </span>
      </div>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">SHA-256 (enregistré)</dt>
          <dd className="truncate font-mono text-xs">{result.sha256.expected}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">SHA-256 (calculé maintenant)</dt>
          <dd className={cn('truncate font-mono text-xs', !result.sha256.match && 'text-destructive')}>{result.sha256.actual ?? '—'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Taille (enregistrée / réelle)</dt>
          <dd className="tabular-nums">
            {formatBytes(result.sizeBytes.expected)} / {formatBytes(result.sizeBytes.actual)}
          </dd>
        </div>
      </dl>
      {result.problems.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-5 text-sm text-destructive">
          {result.problems.map((p, i) => (
            <li key={i}>{p}</li>
          ))}
        </ul>
      )}
      {result.inspection && <InspectionSummary inspection={result.inspection} />}
    </div>
  );
}
