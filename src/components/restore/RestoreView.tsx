'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ArchiveRestore, Loader2, Play, Plus, RotateCw, ScanSearch, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { ErrorState } from '@/components/common/ErrorState';
import { Field, fieldA11y } from '@/components/common/Field';
import { PageHeader } from '@/components/common/Page';
import { CardSkeleton } from '@/components/common/Skeletons';
import { ToolsMissingBanner } from '@/components/common/ToolsMissingBanner';
import { TypedConfirmDialog } from '@/components/common/TypedConfirmDialog';
import { DryRunView } from '@/components/operations/DryRunView';
import { OperationHeader } from '@/components/operations/OperationHeader';
import { OperationProgress } from '@/components/operations/OperationProgress';
import { OperationsTable } from '@/components/operations/OperationsTable';
import { VerifyLevelPicker } from '@/components/operations/VerifyLevelPicker';
import { ConnectionSelect, useDatabases } from '@/components/pickers/Pickers';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { errorMessage } from '@/lib/client/api';
import { countLabel, formatBytes, formatDateTime, plural } from '@/lib/client/format';
import { useAsyncQuery, useSubmit } from '@/lib/client/hooks';
import { backupOriginLabel, destinationDbNameError } from '@/lib/client/operationModel';
import {
  backupsApi,
  restoresApi,
  type ArchiveInspectionDTO,
  type BackupDetail,
  type BackupDTO,
  type RestoreBody,
  type RestoreDryRunReport,
} from '@/lib/client/operations';
import { useConnections, useToolsReadiness } from '@/lib/client/useShared';
import type { CompareLevel } from '@/server/types';
import { parseWorkers } from '@/components/migrations/plan';

export function RestoreView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const opId = params.get('op');

  const setQuery = (next: Record<string, string | null>) => {
    const sp = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(next)) {
      if (v) sp.set(k, v);
      else sp.delete(k);
    }
    const qs = sp.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  if (opId) {
    return (
      <>
        <OperationHeader
          opId={opId}
          back={{ href: '/restore', label: 'Restauration' }}
          labels={{ source: 'Base de l’archive', destination: 'Destination (nouvelle base)' }}
          actions={
            <Button variant="outline" onClick={() => setQuery({ op: null, backup: null })}>
              <Plus /> Nouvelle restauration
            </Button>
          }
        />
        <OperationProgress key={opId} opId={opId} />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Restauration"
        description="Restaurer une archive de sauvegarde dans une nouvelle base vide. Les données existantes ne sont jamais écrasées."
      />
      <RestoreForm initialBackup={params.get('backup')} onStarted={(id) => setQuery({ op: id, backup: null })} />
      <section className="mt-10 space-y-3">
        <h2 className="text-sm font-semibold">Restaurations récentes</h2>
        <RecentRestores />
      </section>
    </>
  );
}

function RecentRestores() {
  const [offset, setOffset] = useState(0);
  return (
    <OperationsTable
      type="restore"
      offset={offset}
      onOffsetChange={setOffset}
      hrefFor={(op) => `/restore?op=${encodeURIComponent(op.id)}`}
      empty={{
        icon: ArchiveRestore,
        title: 'Aucune restauration pour l’instant',
        description: 'Les restaurations lancées apparaissent ici avec leur rapport de vérification.',
      }}
    />
  );
}

function archiveCollections(inspection: ArchiveInspectionDTO | null, backup: BackupDTO | null, db: string | null) {
  if (!db) return null;
  if (inspection) {
    return inspection.namespaces
      .filter((n) => n.db === db)
      .map((n) => ({ name: n.collection, documents: n.documents as number | null, bytes: n.bsonBytes as number | null, type: n.type }));
  }
  if (backup && Array.isArray(backup.collections) && backup.db === db) {
    return backup.collections.map((name) => ({ name, documents: null, bytes: null, type: 'collection' }));
  }
  return null;
}

function RestoreForm({ initialBackup, onStarted }: { initialBackup: string | null; onStarted: (opId: string) => void }) {
  const connections = useConnections();
  const tools = useToolsReadiness();
  const backups = useAsyncQuery<BackupDTO[]>('restore-backups', (signal) => backupsApi.list({ limit: 500 }, { signal }));
  const [backupId, setBackupId] = useState<string | null>(initialBackup);
  const detail = useAsyncQuery<BackupDetail>(backupId ? `backup-detail:${backupId}` : null, (signal) => backupsApi.detail(backupId as string, { signal }));
  const [inspected, setInspected] = useState<{ id: string; inspection: ArchiveInspectionDTO | null; problems: string[] } | null>(null);
  const inspect = useSubmit();
  const [archiveDbChoice, setArchiveDb] = useState<string | null>(null);
  const [destConn, setDestConn] = useState<string | null>(null);
  const [destDb, setDestDb] = useState('');
  const [destTouched, setDestTouched] = useState(false);
  const [mode, setMode] = useState<'all' | 'some'>('all');
  const [picked, setPicked] = useState<{ key: string; names: Set<string> } | null>(null);
  const [verify, setVerify] = useState<CompareLevel>('quick');
  const [workers, setWorkers] = useState('');
  const [dryRun, setDryRun] = useState<{ key: string; report: RestoreDryRunReport } | null>(null);
  const [dryError, setDryError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const dry = useSubmit();
  const destDbs = useDatabases(destConn);

  const backup = (backupId && detail.data?.backup.id === backupId ? detail.data.backup : null) ?? backups.data?.find((b) => b.id === backupId) ?? null;
  const inspection =
    (inspected && inspected.id === backupId ? inspected.inspection : null) ?? (detail.data?.backup.id === backupId ? detail.data.inspection : null);
  const archiveDbs = inspection ? inspection.databases : backup ? [backup.db] : [];
  const archiveDb = archiveDbChoice && archiveDbs.includes(archiveDbChoice) ? archiveDbChoice : archiveDbs.length === 1 ? (archiveDbs[0] ?? null) : null;
  const cols = useMemo(() => archiveCollections(inspection, backup, archiveDb), [inspection, backup, archiveDb]);
  const pickKey = `${backupId}:${archiveDb}`;
  const selected = picked && picked.key === pickKey ? picked.names : new Set((cols ?? []).map((c) => c.name));

  const destNameError = destinationDbNameError(destDb);
  const destFieldError = destTouched ? (destNameError ?? undefined) : undefined;
  const existing = destDbs.data?.find((d) => d.name === destDb) ?? null;
  const workersParsed = parseWorkers(workers);

  const body: RestoreBody | null =
    backupId && archiveDb && destConn && !destNameError && workersParsed !== null && (mode === 'all' || selected.size > 0)
      ? {
          backupId,
          archiveDb,
          destination: { connectionId: destConn, db: destDb },
          collections: mode === 'all' ? 'all' : [...selected].sort(),
          verify,
          tuning: typeof workersParsed === 'number' ? { numInsertionWorkersPerCollection: workersParsed } : {},
        }
      : null;
  const key = body ? JSON.stringify(body) : null;
  const validDry = dryRun && dryRun.key === key ? dryRun.report : null;

  const runInspect = async () => {
    if (!backupId) return;
    try {
      const res = await inspect.run(() => backupsApi.verify(backupId));
      if (res) {
        setInspected({ id: backupId, inspection: res.inspection, problems: res.problems });
        if (res.status !== 'ok') toast.error('L’archive n’est pas intacte', { description: res.problems.join(' ') });
      }
    } catch (err) {
      toast.error('Échec de l’inspection', { description: errorMessage(err) });
    }
  };

  const runDry = async () => {
    if (!body || !key) return;
    setDryError(null);
    try {
      const report = await dry.run(() => restoresApi.dryRun(body));
      if (report) setDryRun({ key, report });
    } catch (err) {
      setDryError(errorMessage(err));
    }
  };

  const destName = connections.byId.get(destConn ?? '')?.name;
  const usable = (backups.data ?? []).filter((b) => b.status === 'ok' || b.id === backupId);

  return (
    <div className="space-y-6">
      <ToolsMissingBanner />
      <Alert variant="success" className="border-primary/30 bg-primary/5">
        <ShieldCheck />
        <AlertTitle>Restauration non destructive — la destination doit être une nouvelle base vide</AlertTitle>
        <AlertDescription>
          <p>DataBridge ne supprime ni n’écrase jamais de données. Une destination qui contient déjà des collections est refusée.</p>
        </AlertDescription>
      </Alert>

      <Section n={1} title="Sauvegarde">
        {backups.data === null ? (
          backups.status === 'error' ? (
            <ErrorState error={backups.error} title="Impossible de charger les sauvegardes" onRetry={backups.reload} />
          ) : (
            <Skeleton className="h-9 w-full" />
          )
        ) : usable.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Aucune sauvegarde intacte disponible.{' '}
            <Link href="/backups" className="text-primary underline-offset-4 hover:underline">
              En créer ou en importer une dans Sauvegardes
            </Link>
            .
          </p>
        ) : (
          <div className="space-y-3">
            <Field id="rs-backup" label="Archive de sauvegarde">
              <Select
                value={backupId ?? undefined}
                onValueChange={(v) => {
                  setBackupId(v);
                  setArchiveDb(null);
                }}
              >
                <SelectTrigger id="rs-backup" className="w-full">
                  <SelectValue placeholder="Choisir une sauvegarde" />
                </SelectTrigger>
                <SelectContent>
                  {usable.map((b) => (
                    <SelectItem key={b.id} value={b.id} textValue={b.db}>
                      <span className="truncate font-mono text-[13px]">{b.db}</span>
                      <span className="text-xs text-muted-foreground">
                        {formatDateTime(b.createdAt)} · {formatBytes(b.sizeBytes)} · {backupOriginLabel(b.origin).toLowerCase()}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {backupId && detail.status === 'error' && <ErrorState error={detail.error} title="Impossible de charger cette sauvegarde" onRetry={detail.reload} />}
            {backup && (
              <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
                <span className="font-mono text-xs">{backup.fileName}</span>
                <span>SHA-256 {backup.sha256.slice(0, 12)}…</span>
                {inspection ? (
                  <span className="text-success">
                    Archive inspectée&nbsp;: {countLabel(inspection.totalDocuments, 'document')}
                  </span>
                ) : (
                  <Button variant="outline" size="sm" onClick={() => void runInspect()} disabled={inspect.pending}>
                    {inspect.pending ? <Loader2 className="animate-spin" /> : <ScanSearch />} Inspecter l’archive
                  </Button>
                )}
              </div>
            )}
            {backup && !inspection && (
              <p className="text-xs text-muted-foreground">
                L’inspection de l’archive liste les bases et les collections qu’elle contient (le SHA-256 est contrôlé en même temps).
              </p>
            )}
          </div>
        )}
      </Section>

      {backup && (
        <Section n={2} title="Base dans l’archive">
          {archiveDbs.length > 1 ? (
            <Field id="rs-adb" label="Base à restaurer" hint="Cette archive contient plusieurs bases.">
              <Select value={archiveDb ?? undefined} onValueChange={setArchiveDb}>
                <SelectTrigger id="rs-adb" className="w-full sm:w-80">
                  <SelectValue placeholder="Choisir une base" />
                </SelectTrigger>
                <SelectContent>
                  {archiveDbs.map((d) => (
                    <SelectItem key={d} value={d}>
                      <span className="font-mono text-[13px]">{d}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          ) : (
            <p className="text-sm">
              <span className="font-mono">{archiveDb ?? '—'}</span>
            </p>
          )}
        </Section>
      )}

      {archiveDb && (
        <Section n={3} title="Destination">
          <div className="grid gap-4 md:grid-cols-2">
            <Field id="rs-conn" label="Connexion de destination">
              <ConnectionSelect id="rs-conn" connections={connections} value={destConn} onChange={setDestConn} />
            </Field>
            <Field id="rs-db" label="Nom de la nouvelle base" error={destFieldError} hint="Ne doit pas encore exister, ou doit être vide.">
              <Input
                {...fieldA11y('rs-db', destFieldError, true)}
                value={destDb}
                onChange={(e) => {
                  setDestDb(e.target.value);
                  setDestTouched(true);
                }}
                onBlur={() => setDestTouched(true)}
                placeholder={`${archiveDb}_restauree`}
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
                data-testid="restore-dest-db"
              />
            </Field>
          </div>
          {existing && (
            <p className={`mt-2 text-sm ${existing.empty === false ? 'text-destructive' : 'text-warning'}`}>
              {existing.empty === false
                ? `« ${destDb} » existe déjà et n’est pas vide : la simulation bloquera. Choisir un autre nom.`
                : `« ${destDb} » existe déjà mais semble vide ; elle est contrôlée de nouveau avant toute écriture.`}
            </p>
          )}
        </Section>
      )}

      {archiveDb && (
        <Section n={4} title="Collections et vérification">
          <div className="space-y-5">
            <fieldset className="space-y-2">
              <legend className="mb-1 text-sm font-medium">Collections</legend>
              <div className="flex flex-wrap gap-4 text-sm">
                <label className="flex cursor-pointer items-center gap-2">
                  <input type="radio" name="rs-mode" checked={mode === 'all'} onChange={() => setMode('all')} className="accent-[var(--primary)]" />
                  Toutes les collections de la base de l’archive
                </label>
                <label className={`flex items-center gap-2 ${cols ? 'cursor-pointer' : 'opacity-50'}`}>
                  <input type="radio" name="rs-mode" checked={mode === 'some'} onChange={() => setMode('some')} disabled={!cols} className="accent-[var(--primary)]" />
                  Choisir les collections
                </label>
              </div>
              {!cols && <p className="text-xs text-muted-foreground">Inspecter l’archive pour choisir des collections une à une.</p>}
              {mode === 'some' && cols && (
                <ArchiveCollectionList cols={cols} selected={selected} onChange={(names) => setPicked({ key: pickKey, names })} />
              )}
            </fieldset>
            <div className="space-y-2">
              <p className="text-sm font-medium">Vérification après la restauration</p>
              <VerifyLevelPicker value={verify} onChange={setVerify} context="restore" />
            </div>
            <Field
              id="rs-workers"
              label="Processus d’insertion par collection"
              hint="Vide : valeur par défaut de l’outil."
              error={workersParsed === null ? 'Entre 1 et 16.' : undefined}
              className="sm:max-w-xs"
            >
              <Input {...fieldA11y('rs-workers', workersParsed === null ? 'x' : undefined, true)} type="number" min={1} max={16} value={workers} onChange={(e) => setWorkers(e.target.value)} placeholder="Par défaut" />
            </Field>
          </div>
        </Section>
      )}

      {archiveDb && (
        <Section n={5} title="Simulation">
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">Contrôle l’archive, la destination et les droits sans rien écrire.</p>
              <Button variant={validDry ? 'outline' : 'default'} onClick={() => void runDry()} disabled={!body || dry.pending} data-testid="restore-dry-run">
                {dry.pending ? <Loader2 className="animate-spin" /> : <RotateCw />}
                {validDry ? 'Relancer' : 'Lancer la simulation'}
              </Button>
            </div>
            {dryError && (
              <Alert variant="destructive">
                <AlertTitle>La simulation n’a pas pu être effectuée</AlertTitle>
                <AlertDescription>
                  <p>{dryError}</p>
                </AlertDescription>
              </Alert>
            )}
            {dry.pending && !validDry && <CardSkeleton />}
            {validDry && <DryRunView report={validDry} />}
            {dryRun && !validDry && !dry.pending && (
              <p className="text-sm text-warning">Les réglages ont changé depuis la dernière simulation : la relancer.</p>
            )}
          </div>
        </Section>
      )}

      {validDry && body && (
        <Section n={6} title="Restauration">
          <div className="space-y-3">
            {tools.ready === false && <p className="text-sm text-warning">{tools.reason}</p>}
            <Button onClick={() => setConfirmOpen(true)} disabled={validDry.blocking || tools.ready === false} data-testid="start-restore">
              <Play /> Restaurer dans {body.destination.db}
            </Button>
            {validDry.blocking && <p className="text-sm text-destructive">Impossible de restaurer tant qu’un contrôle est en échec.</p>}
          </div>
          <TypedConfirmDialog
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            title="Lancer la restauration"
            description={
              <>
                La base <span className="font-mono text-foreground">{body.archiveDb}</span> de l’archive sera restaurée dans la nouvelle
                base <span className="font-mono text-foreground">{body.destination.db}</span> sur {destName}.
              </>
            }
            expected={body.destination.db}
            confirmLabel="Lancer la restauration"
            destructive={false}
            onConfirm={async (idempotencyKey) => {
              const res = await restoresApi.start(
                { dryRunId: validDry.id, planHash: validDry.planHash, confirmation: body.destination.db },
                { idempotencyKey },
              );
              toast.success('Restauration lancée', { description: body.destination.db });
              onStarted(res.opId);
            }}
          />
        </Section>
      )}
    </div>
  );
}

function Section({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border bg-card p-4 sm:p-5" aria-labelledby={`rs-step-${n}`}>
      <h2 id={`rs-step-${n}`} className="mb-4 flex items-center gap-2 text-sm font-semibold">
        <span className="flex size-5 items-center justify-center rounded-full border font-mono text-[10px] text-muted-foreground">{n}</span>
        {title}
      </h2>
      {children}
    </section>
  );
}

function ArchiveCollectionList({
  cols,
  selected,
  onChange,
}: {
  cols: { name: string; documents: number | null; bytes: number | null; type: string }[];
  selected: Set<string>;
  onChange: (s: Set<string>) => void;
}) {
  const all = cols.every((c) => selected.has(c.name));
  return (
    <div className="max-h-72 overflow-auto rounded-lg border">
      <ul className="divide-y">
        <li className="flex items-center gap-3 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <Checkbox
            checked={all ? true : selected.size > 0 ? 'indeterminate' : false}
            onCheckedChange={(v) => onChange(v === true ? new Set(cols.map((c) => c.name)) : new Set())}
            aria-label="Sélectionner toutes les collections"
          />
          {selected.size} sur {cols.length} {plural(selected.size, 'sélectionnée')}
        </li>
        {cols.map((c, i) => {
          const id = `rs-col-${i}`;
          return (
            <li key={c.name} className="flex items-center gap-3 px-3 py-2 text-sm">
              <Checkbox
                id={id}
                checked={selected.has(c.name)}
                onCheckedChange={(v) => {
                  const next = new Set(selected);
                  if (v === true) next.add(c.name);
                  else next.delete(c.name);
                  onChange(next);
                }}
              />
              <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer truncate font-mono text-[13px]">
                {c.name}
              </label>
              <span className="text-xs text-muted-foreground tabular-nums">
                {c.documents !== null ? `${countLabel(c.documents, 'document')} · ${formatBytes(c.bytes)}` : ''}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
