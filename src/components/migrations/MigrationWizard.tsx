'use client';

import { useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeft, ArrowRight, Check, Database, Loader2, Play, RotateCw, ShieldCheck, TriangleAlert, Wand2 } from 'lucide-react';
import { toast } from 'sonner';
import { Field, fieldA11y } from '@/components/common/Field';
import { ToolsMissingBanner } from '@/components/common/ToolsMissingBanner';
import { TypedConfirmDialog } from '@/components/common/TypedConfirmDialog';
import { DryRunView } from '@/components/operations/DryRunView';
import { DBHASH_WARNING, LEVEL_EXPLANATIONS, VerifyLevelPicker } from '@/components/operations/VerifyLevelPicker';
import {
  CollectionPicker,
  ConnectionSelect,
  DatabaseSelect,
  useCollections,
  useDatabases,
} from '@/components/pickers/Pickers';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { errorMessage } from '@/lib/client/api';
import { formatBytes, formatNumber, plural } from '@/lib/client/format';
import { useApiQuery, useSubmit } from '@/lib/client/hooks';
import { destinationDbNameError } from '@/lib/client/operationModel';
import { migrationsApi, type MigrationDryRun, type MigrationPlanBody } from '@/lib/client/operations';
import { useConnections, useToolsReadiness } from '@/lib/client/useShared';
import type { SettingsPayload } from '@/lib/system';
import { cn } from '@/lib/utils';
import type { CompareLevel, ReadPreferenceMode } from '@/server/types';
import { buildMigrationPlan, planKey, tuningValid, type TuningForm } from './plan';

export const WIZARD_STEPS = [
  'Choisir la source',
  'Choisir la destination',
  'Choisir les collections',
  'Configurer la migration',
  'Vérifier et simuler',
  'Exécuter et vérifier',
] as const;

const READ_PREFS: ReadPreferenceMode[] = ['primary', 'primaryPreferred', 'secondary', 'secondaryPreferred', 'nearest'];

/**
 * Assistant de migration en six étapes. Tout est réel : listes de bases et de collections
 * lues sur les serveurs, contrôle à blanc exécuté par le serveur, lancement exigeant la
 * saisie du nom exact de la base de destination.
 */
export function MigrationWizard() {
  const router = useRouter();
  const params = useSearchParams();
  const connections = useConnections();
  const tools = useToolsReadiness();
  const settings = useApiQuery<SettingsPayload>('/api/settings');

  const [step, setStep] = useState(0);
  const [sourceConn, setSourceConn] = useState<string | null>(params.get('connection'));
  const [sourceDb, setSourceDb] = useState<string | null>(params.get('connection') ? params.get('db') : null);
  const [destConn, setDestConn] = useState<string | null>(null);
  const [destDb, setDestDb] = useState('');
  const [destTouched, setDestTouched] = useState(false);
  const [selection, setSelection] = useState<{ key: string; names: Set<string> } | null>(null);
  // Par défaut : vérification approfondie (lectures par curseurs, sans verrou). Le niveau
  // `hash` lance dbHash sur la source et n'est jamais choisi d'office.
  const [verify, setVerify] = useState<CompareLevel>('deep');
  const [hashSource, setHashSource] = useState(false);
  const [tuning, setTuning] = useState<TuningForm>({ readPreference: 'default', numParallelCollections: '', numInsertionWorkersPerCollection: '' });
  const [dryRun, setDryRun] = useState<{ key: string; report: MigrationDryRun } | null>(null);
  const [dryRunError, setDryRunError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const dry = useSubmit();

  const sourceDbs = useDatabases(sourceConn);
  const destDbs = useDatabases(destConn);
  const sourceCols = useCollections(sourceConn, sourceDb);

  const colKey = `${sourceConn}:${sourceDb}`;
  const allNames = useMemo(() => (sourceCols.data ?? []).map((c) => c.name), [sourceCols.data]);
  // Par défaut : toutes les collections de la base choisie.
  const selected = selection && selection.key === colKey ? selection.names : new Set(allNames);
  const allSelected = allNames.length > 0 && allNames.every((n) => selected.has(n));

  const destNameError = destinationDbNameError(destDb);
  const sameAsSource = destConn !== null && destConn === sourceConn && destDb === sourceDb;
  const destFieldError = destTouched ? (destNameError ?? (sameAsSource ? 'La destination doit être différente de la source.' : undefined)) : undefined;
  const existingDest = destDbs.data?.find((d) => d.name === destDb) ?? null;

  const plan: MigrationPlanBody | null =
    sourceConn && sourceDb && destConn && !destNameError && !sameAsSource && selected.size > 0
      ? buildMigrationPlan({ sourceConn, sourceDb, destConn, destDb, selected: [...selected], allSelected, verify, tuning, hashSource })
      : null;
  const currentKey = plan ? planKey(plan) : null;
  const validDryRun = dryRun && dryRun.key === currentKey ? dryRun.report : null;

  const stepValid = [
    !!sourceConn && !!sourceDb,
    !!destConn && !destNameError && !sameAsSource,
    selected.size > 0,
    plan !== null && tuningValid(tuning),
    validDryRun !== null && !validDryRun.blocking,
    true,
  ];
  const reachable = (i: number) => stepValid.slice(0, i).every(Boolean);

  const sourceName = connections.byId.get(sourceConn ?? '')?.name;
  const destName = connections.byId.get(destConn ?? '')?.name;

  const runDryRun = async () => {
    if (!plan) return;
    setDryRunError(null);
    const key = planKey(plan);
    try {
      const report = await dry.run(() => migrationsApi.dryRun(plan));
      if (report) setDryRun({ key, report });
    } catch (err) {
      setDryRunError(errorMessage(err));
    }
  };

  const goTo = (i: number) => {
    if (i < 0 || i >= WIZARD_STEPS.length || !reachable(i)) return;
    setStep(i);
    if (i === 4 && !validDryRun && !dry.pending) void runDryRun();
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const defaultReadPref = settings.data?.settings.readPreference;
  const warnCount = validDryRun ? validDryRun.checks.filter((c) => c.status === 'warn').length : 0;

  return (
    <div className="space-y-6">
      <ToolsMissingBanner />

      <Alert variant="success" className="border-primary/30 bg-primary/5" data-testid="non-destructive-banner">
        <ShieldCheck />
        <AlertTitle>Migration non destructive — la base source reste intacte</AlertTitle>
        <AlertDescription>
          <p>
            La source est seulement lue. Les données sont écrites dans une nouvelle base de destination vide ; rien n’est jamais
            supprimé ni écrasé.
          </p>
        </AlertDescription>
      </Alert>

      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-stretch gap-2 sm:gap-3" aria-label="Plan de migration">
        <SideCard
          title="Source"
          connection={sourceName}
          db={sourceDb}
          detail={
            sourceDb
              ? allSelected
                ? 'Toutes les collections'
                : `${selected.size} sur ${allNames.length} ${plural(allNames.length, 'collection')}`
              : undefined
          }
        />
        <div className="flex items-center text-muted-foreground">
          <ArrowRight className="size-4" aria-label="vers" />
        </div>
        <SideCard
          title="Destination"
          connection={destName}
          db={destDb && !destNameError ? destDb : null}
          detail={
            existingDest?.empty === false
              ? 'Existe et n’est pas vide'
              : destConn && destConn === sourceConn
                ? 'Même serveur, nouvelle base'
                : destConn
                  ? 'Nouvelle base vide'
                  : undefined
          }
          accent
        />
      </div>

      <nav aria-label="Étapes de l’assistant">
        <ol className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          {WIZARD_STEPS.map((label, i) => {
            const state = i === step ? 'current' : i < step && stepValid[i] ? 'done' : 'upcoming';
            return (
              <li key={label}>
                <button
                  type="button"
                  onClick={() => goTo(i)}
                  disabled={!reachable(i)}
                  aria-current={i === step ? 'step' : undefined}
                  className={cn(
                    'flex h-full w-full items-center gap-2 rounded-md border px-2.5 py-2 text-left text-xs transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50',
                    state === 'current' ? 'border-primary/60 bg-primary/5 text-foreground' : 'bg-card text-muted-foreground hover:text-foreground',
                  )}
                  data-step-index={i}
                >
                  <span
                    className={cn(
                      'flex size-5 shrink-0 items-center justify-center rounded-full border font-mono text-[10px]',
                      state === 'done' ? 'border-primary bg-primary text-primary-foreground' : state === 'current' ? 'border-primary text-primary' : '',
                    )}
                  >
                    {state === 'done' ? <Check className="size-3" aria-hidden /> : i + 1}
                  </span>
                  <span className="min-w-0 leading-tight font-medium">{label}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <section className="rounded-lg border bg-card p-4 sm:p-5" aria-labelledby="wizard-step-title">
        <h2 id="wizard-step-title" className="mb-4 text-base font-semibold">
          {step + 1}. {WIZARD_STEPS[step]}
        </h2>

        {step === 0 && (
          <div className="grid gap-4 md:grid-cols-2">
            <Field id="src-conn" label="Connexion source">
              <ConnectionSelect
                id="src-conn"
                connections={connections}
                value={sourceConn}
                onChange={(id) => {
                  setSourceConn(id);
                  setSourceDb(null);
                }}
              />
            </Field>
            <Field id="src-db" label="Base source" hint="Les bases système (admin, local, config) ne peuvent pas être migrées.">
              <DatabaseSelect id="src-db" databases={sourceConn ? sourceDbs : null} value={sourceDb} onChange={setSourceDb} />
            </Field>
          </div>
        )}

        {step === 1 && (
          <div className="space-y-4">
            <div className="grid gap-4 md:grid-cols-2">
              <Field id="dst-conn" label="Connexion de destination" hint="Le même serveur que la source est autorisé, avec un autre nom de base.">
                <ConnectionSelect id="dst-conn" connections={connections} value={destConn} onChange={setDestConn} />
              </Field>
              <Field
                id="dst-db"
                label="Nom de la base de destination"
                hint="Un nouveau nom : la base ne doit pas encore exister, ou doit être vide."
                error={destFieldError}
              >
                <div className="flex gap-2">
                  <Input
                    {...fieldA11y('dst-db', destFieldError, true)}
                    value={destDb}
                    onChange={(e) => {
                      setDestDb(e.target.value);
                      setDestTouched(true);
                    }}
                    onBlur={() => setDestTouched(true)}
                    placeholder={sourceDb ? `${sourceDb}_copie` : 'nouvelle_base'}
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono"
                    data-testid="dest-db-input"
                  />
                  {sourceDb && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setDestDb(`${sourceDb}_copie`);
                        setDestTouched(true);
                      }}
                    >
                      <Wand2 /> Suggérer
                    </Button>
                  )}
                </div>
              </Field>
            </div>
            {existingDest && (
              <Alert variant={existingDest.empty === false ? 'destructive' : 'warning'}>
                <Database />
                <AlertTitle>
                  {existingDest.empty === false ? `« ${destDb} » existe déjà et n’est pas vide` : `« ${destDb} » existe déjà`}
                </AlertTitle>
                <AlertDescription>
                  <p>
                    {existingDest.empty === false
                      ? 'La simulation bloquera : DataBridge n’écrit que dans des bases vides et n’écrase jamais de données. Choisir un autre nom.'
                      : 'Elle semble vide ; la simulation la contrôle de nouveau avant toute écriture.'}
                  </p>
                </AlertDescription>
              </Alert>
            )}
            {destConn && destDbs.data && destDbs.data.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Bases existantes sur ce serveur&nbsp;:{' '}
                <span className="font-mono">
                  {destDbs.data
                    .map((d) => d.name)
                    .slice(0, 12)
                    .join(', ')}
                  {destDbs.data.length > 12 ? '…' : ''}
                </span>
              </p>
            )}
          </div>
        )}

        {step === 2 && (
          <CollectionPicker
            state={sourceCols}
            selected={selected}
            onChange={(names) => setSelection({ key: colKey, names })}
          />
        )}

        {step === 3 && (
          <div className="space-y-6">
            <div className="space-y-2">
              <h3 className="text-sm font-medium">Vérification après le transfert</h3>
              <VerifyLevelPicker value={verify} onChange={setVerify} context="migration" />
              {verify === 'hash' && (
                <Alert variant="warning" data-testid="verify-hash-warning">
                  <TriangleAlert />
                  <AlertTitle>Le niveau Empreinte (dbHash) exécute dbHash sur la source et sur la destination</AlertTitle>
                  <AlertDescription>
                    <p>{DBHASH_WARNING} Le niveau Approfondie prouve la même chose sans aucun verrou.</p>
                  </AlertDescription>
                </Alert>
              )}
              <p className="text-xs text-muted-foreground">
                Quel que soit le niveau, la copie est toujours précédée d’une archive de sauvegarde de la source (mongodump, SHA-256),
                conservée dans Sauvegardes.
              </p>
            </div>
            <div className="space-y-2">
              <h3 className="text-sm font-medium">Détection des modifications de la source</h3>
              <p className="text-xs text-muted-foreground">
                Par défaut, les écritures dans la source pendant la migration sont détectées par un change stream (lecture seule, sans
                verrou) et en comparant les métadonnées, les index et les nombres exacts de documents de la source avant et après la
                copie.
              </p>
              <div className="flex items-start gap-3">
                <Switch id="hash-source" checked={hashSource} onCheckedChange={setHashSource} data-testid="hash-source-switch" />
                <Label htmlFor="hash-source" className="font-normal leading-snug">
                  Calculer l’empreinte de la base source (peut bloquer brièvement les écritures sur la source)
                </Label>
              </div>
              {hashSource && (
                <Alert variant="warning" data-testid="hash-source-warning">
                  <TriangleAlert />
                  <AlertTitle>dbHash sera exécuté deux fois sur la source (avant et après la copie)</AlertTitle>
                  <AlertDescription>
                    <p>{DBHASH_WARNING} Chaque exécution est limitée à 60&nbsp;secondes.</p>
                  </AlertDescription>
                </Alert>
              )}
            </div>
            <div className="space-y-2">
              <h3 className="text-sm font-medium">Réglages des outils</h3>
              <div className="grid gap-4 md:grid-cols-3">
                <Field id="rp" label="Préférence de lecture (source)" hint={defaultReadPref ? `Par défaut selon les réglages : ${defaultReadPref}.` : undefined}>
                  <Select value={tuning.readPreference} onValueChange={(v) => setTuning((t) => ({ ...t, readPreference: v as TuningForm['readPreference'] }))}>
                    <SelectTrigger id="rp" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">Par défaut</SelectItem>
                      {READ_PREFS.map((r) => (
                        <SelectItem key={r} value={r}>
                          {r}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <NumberField
                  id="npc"
                  label="Collections en parallèle (export)"
                  value={tuning.numParallelCollections}
                  onChange={(v) => setTuning((t) => ({ ...t, numParallelCollections: v }))}
                />
                <NumberField
                  id="niw"
                  label="Processus d’insertion par collection"
                  value={tuning.numInsertionWorkersPerCollection}
                  onChange={(v) => setTuning((t) => ({ ...t, numInsertionWorkersPerCollection: v }))}
                />
              </div>
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">
                La simulation se connecte aux deux serveurs et contrôle tout sans rien écrire.
              </p>
              <Button variant="outline" onClick={() => void runDryRun()} disabled={dry.pending || !plan} data-testid="run-dry-run">
                {dry.pending ? <Loader2 className="animate-spin" /> : <RotateCw />}
                {validDryRun ? 'Relancer' : 'Lancer la simulation'}
              </Button>
            </div>
            {dryRunError && (
              <Alert variant="destructive">
                <AlertTitle>La simulation n’a pas pu être effectuée</AlertTitle>
                <AlertDescription>
                  <p>{dryRunError}</p>
                </AlertDescription>
              </Alert>
            )}
            {dry.pending && !validDryRun && (
              <div className="flex items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-sm text-muted-foreground" role="status">
                <Loader2 className="size-4 animate-spin" aria-hidden /> Contrôles préalables en cours sur les deux serveurs…
              </div>
            )}
            {validDryRun && <DryRunView report={validDryRun} />}
          </div>
        )}

        {step === 5 && validDryRun && plan && (
          <div className="space-y-4">
            <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
              <Summary label="Source">
                <span className="font-mono">{plan.source.db}</span> sur {sourceName}
              </Summary>
              <Summary label="Destination (nouvelle base)">
                <span className="font-mono">{plan.destination.db}</span> sur {destName}
              </Summary>
              <Summary label="Collections">
                {plan.source.collections
                  ? `${plan.source.collections.length} ${plural(plan.source.collections.length, 'sélectionnée')}`
                  : `Toutes (${formatNumber(allNames.length)})`}
              </Summary>
              <Summary label="Vérification">{LEVEL_EXPLANATIONS.migration[plan.verify].title}</Summary>
              <Summary label="dbHash sur la source">
                {plan.hashSource || plan.verify === 'hash' ? (
                  <span className="text-warning">
                    Oui (
                    {[plan.hashSource ? 'avant et après la copie' : null, plan.verify === 'hash' ? 'vérification Empreinte' : null]
                      .filter(Boolean)
                      .join(', ')}
                    )&nbsp;: peut bloquer brièvement les écritures
                  </span>
                ) : (
                  'Non (change stream, métadonnées et nombres exacts uniquement)'
                )}
              </Summary>
              <Summary label="Taille estimée">{formatBytes(validDryRun.estimatedBytes)}</Summary>
              <Summary label="Simulation">
                {warnCount} {plural(warnCount, 'avertissement')}, aucun problème bloquant
              </Summary>
            </dl>
            <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
              <li>La source est sauvegardée avec mongodump dans une archive (SHA-256 enregistré).</li>
              <li>La destination est de nouveau contrôlée vide, puis restaurée avec mongorestore (jamais avec --drop).</li>
              <li>La copie est vérifiée (niveau {LEVEL_EXPLANATIONS.migration[plan.verify].title.toLowerCase()}) et un rapport est enregistré.</li>
            </ol>
            {tools.ready === false && (
              <Alert variant="warning">
                <AlertTitle>Outils MongoDB indisponibles</AlertTitle>
                <AlertDescription>
                  <p>{tools.reason}</p>
                </AlertDescription>
              </Alert>
            )}
            <Button onClick={() => setConfirmOpen(true)} disabled={tools.ready === false} data-testid="start-migration">
              <Play /> Lancer la migration
            </Button>
          </div>
        )}

        <div className="mt-6 flex items-center justify-between gap-3 border-t pt-4">
          <Button variant="ghost" onClick={() => goTo(step - 1)} disabled={step === 0}>
            <ArrowLeft /> Retour
          </Button>
          {step < 5 && (
            <Button onClick={() => goTo(step + 1)} disabled={!stepValid[step] || (step === 4 && dry.pending)} data-testid="wizard-next">
              {step === 3 ? 'Vérifier et simuler' : step === 4 ? 'Continuer' : 'Suivant'} <ArrowRight />
            </Button>
          )}
        </div>
        {step === 4 && validDryRun?.blocking && (
          <p className="mt-2 text-right text-xs text-destructive" role="status">
            Impossible de continuer tant qu’un contrôle est en échec.
          </p>
        )}
      </section>

      {validDryRun && plan && (
        <TypedConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title="Lancer la migration"
          description={
            <>
              Les données seront écrites dans la nouvelle base <span className="font-mono text-foreground">{plan.destination.db}</span> sur{' '}
              {destName}. La source <span className="font-mono text-foreground">{plan.source.db}</span> est seulement lue.
            </>
          }
          expected={plan.destination.db}
          confirmLabel="Lancer la migration"
          destructive={false}
          onConfirm={async (idempotencyKey) => {
            const res = await migrationsApi.start(
              { dryRunId: validDryRun.id, planHash: validDryRun.planHash, confirmation: plan.destination.db },
              { idempotencyKey },
            );
            toast.success('Migration lancée', { description: `${plan.source.db} → ${plan.destination.db}` });
            router.push(`/migrations/${encodeURIComponent(res.opId)}`);
          }}
        />
      )}
    </div>
  );
}

function SideCard({ title, connection, db, detail, accent = false }: { title: string; connection?: string; db: string | null; detail?: string; accent?: boolean }) {
  return (
    <div className={cn('min-w-0 rounded-lg border bg-card px-3 py-2.5 sm:px-4 sm:py-3', accent && 'border-primary/30')} data-side={title.toLowerCase()}>
      <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{title}</p>
      {connection || db ? (
        <>
          <p className="mt-1 truncate font-mono text-sm font-medium">{db ?? '—'}</p>
          <p className="truncate text-xs text-muted-foreground">
            {connection ?? '—'}
            {detail ? ` · ${detail}` : ''}
          </p>
        </>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">Non choisie</p>
      )}
    </div>
  );
}

function NumberField({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (v: string) => void }) {
  const n = Number(value);
  const error = value !== '' && (!Number.isInteger(n) || n < 1 || n > 16) ? 'Entre 1 et 16.' : undefined;
  return (
    <Field id={id} label={label} hint="Vide : valeur par défaut de l’outil." error={error}>
      <Input {...fieldA11y(id, error, true)} type="number" inputMode="numeric" min={1} max={16} step={1} value={value} onChange={(e) => onChange(e.target.value)} placeholder="Par défaut" />
    </Field>
  );
}

function Summary({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5">{children}</dd>
    </div>
  );
}
