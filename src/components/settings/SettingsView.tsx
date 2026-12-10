'use client';

import { useState } from 'react';
import { CheckCircle2, CircleAlert, Loader2, Moon, Sun } from 'lucide-react';
import { toast } from 'sonner';
import { ErrorState } from '@/components/common/ErrorState';
import { Field, fieldA11y } from '@/components/common/Field';
import { PageHeader } from '@/components/common/Page';
import { CardSkeleton } from '@/components/common/Skeletons';
import { useTheme } from '@/components/theme/ThemeProvider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { api, errorMessage, fieldIssues } from '@/lib/client/api';
import { formatNumber } from '@/lib/client/format';
import { useApiQuery, useSubmit } from '@/lib/client/hooks';
import type { PathStatus, Settings, SettingsPayload, ToolsPayload } from '@/lib/system';
import type { Theme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { ToolsStatus } from './ToolsCard';

type ReadPreference = Settings['readPreference'];
const READ_PREFERENCES: ReadPreference[] = ['primary', 'primaryPreferred', 'secondary', 'secondaryPreferred', 'nearest'];

interface FormValues {
  toolsDir: string;
  backupDir: string;
  maxConcurrentWrites: string;
  maxConcurrentReads: string;
  deepCompareSampleLimit: string;
  readPreference: ReadPreference;
}

type FormErrors = Partial<Record<keyof FormValues, string>>;

function toForm(s: Settings): FormValues {
  return {
    toolsDir: s.toolsDir ?? '',
    backupDir: s.backupDir ?? '',
    maxConcurrentWrites: String(s.maxConcurrentWrites),
    maxConcurrentReads: String(s.maxConcurrentReads),
    deepCompareSampleLimit: String(s.deepCompareSampleLimit),
    readPreference: s.readPreference,
  };
}

const isAbsolutePath = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');

function intIn(value: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(value.trim())) return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/** Valeurs du formulaire -> mise à jour partielle (seuls les champs modifiés sont envoyés). */
function toPatch(values: FormValues, current: Settings): { patch: Partial<Settings>; errors: FormErrors } {
  const errors: FormErrors = {};
  const patch: Partial<Settings> = {};

  const toolsDir = values.toolsDir.trim() || null;
  if (toolsDir && !isAbsolutePath(toolsDir)) errors.toolsDir = 'Saisir un chemin absolu, ou laisser vide pour la recherche automatique.';
  else if (toolsDir !== current.toolsDir) patch.toolsDir = toolsDir;

  const backupDir = values.backupDir.trim() || null;
  if (backupDir && !isAbsolutePath(backupDir)) errors.backupDir = 'Saisir un chemin absolu, ou laisser vide pour le dossier par défaut.';
  else if (backupDir !== current.backupDir) patch.backupDir = backupDir;

  const writes = intIn(values.maxConcurrentWrites, 1, 4);
  if (writes === null) errors.maxConcurrentWrites = 'Entre 1 et 4.';
  else if (writes !== current.maxConcurrentWrites) patch.maxConcurrentWrites = writes;

  const reads = intIn(values.maxConcurrentReads, 1, 8);
  if (reads === null) errors.maxConcurrentReads = 'Entre 1 et 8.';
  else if (reads !== current.maxConcurrentReads) patch.maxConcurrentReads = reads;

  const samples = intIn(values.deepCompareSampleLimit, 0, 100_000);
  if (samples === null) errors.deepCompareSampleLimit = 'Entre 0 et 100 000.';
  else if (samples !== current.deepCompareSampleLimit) patch.deepCompareSampleLimit = samples;

  if (values.readPreference !== current.readPreference) patch.readPreference = values.readPreference;
  return { patch, errors };
}

export function SettingsView() {
  const settings = useApiQuery<SettingsPayload>('/api/settings');
  const tools = useApiQuery<ToolsPayload>('/api/system/tools');
  // « Vérifier de nouveau » : nouvelle détection forcée (sinon résultat en cache 30 s côté serveur).
  const recheckTools = async () => {
    try {
      await api.get<ToolsPayload>('/api/system/tools?refresh=1');
    } catch {
      // L'erreur réelle s'affiche au rechargement ci-dessous.
    }
    tools.reload();
  };

  return (
    <>
      <PageHeader title="Réglages" description="Préférences de cet ordinateur. Conservées localement, jamais envoyées ailleurs." />
      <div className="space-y-6">
        <AppearanceCard />

        <Card id="tools" className="scroll-mt-20">
          <CardHeader>
            <CardTitle>Outils MongoDB</CardTitle>
            <CardDescription>mongodump et mongorestore servent aux migrations, sauvegardes et restaurations.</CardDescription>
          </CardHeader>
          <CardContent>
            <ToolsStatus state={tools} onRecheck={() => void recheckTools()} />
          </CardContent>
        </Card>

        {settings.data === null ? (
          settings.status === 'error' ? (
            <ErrorState error={settings.error} title="Impossible de charger les réglages" onRetry={settings.reload} />
          ) : (
            <CardSkeleton />
          )
        ) : (
          <SettingsForm
            // Remonté quand les réglages serveur changent : le formulaire repart des valeurs enregistrées.
            key={JSON.stringify(settings.data.settings)}
            payload={settings.data}
            onSaved={() => {
              settings.reload();
              tools.reload();
            }}
          />
        )}
      </div>
    </>
  );
}

function AppearanceCard() {
  const { theme, setTheme } = useTheme();
  const options: { value: Theme; label: string; icon: typeof Sun }[] = [
    { value: 'dark', label: 'Sombre', icon: Moon },
    { value: 'light', label: 'Clair', icon: Sun },
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Apparence</CardTitle>
        <CardDescription>Le thème sombre est le thème par défaut.</CardDescription>
      </CardHeader>
      <CardContent>
        <div role="radiogroup" aria-label="Thème" className="inline-flex rounded-lg border bg-muted/50 p-[3px]">
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={theme === o.value}
              onClick={() => setTheme(o.value)}
              className={cn(
                'inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-sm font-medium transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40',
                theme === o.value ? 'bg-background text-foreground shadow-sm dark:bg-input/30' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <o.icon className="size-4" aria-hidden /> {o.label}
            </button>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

function PathState({ status, emptyLabel }: { status: PathStatus | null; emptyLabel: string }) {
  if (!status) return <span>{emptyLabel}</span>;
  const ok = status.exists && status.isDirectory;
  const warnings = status.warnings ?? [];
  return (
    <span className="grid min-w-0 gap-1">
      <span className="inline-flex min-w-0 items-start gap-1.5">
        {ok && warnings.length === 0 ? (
          <CheckCircle2 className="mt-px size-3.5 shrink-0 text-success" aria-hidden />
        ) : (
          <CircleAlert className="mt-px size-3.5 shrink-0 text-warning" aria-hidden />
        )}
        <span className="min-w-0 break-all">
          <span className="font-mono">{status.path}</span>
          {' · '}
          {ok ? 'dossier existant' : status.exists ? 'n’est pas un dossier' : 'n’existe pas encore'}
        </span>
      </span>
      {warnings.map((w) => (
        <span key={w} role="status" data-testid="path-warning" className="pl-5 text-warning">
          {w}
        </span>
      ))}
    </span>
  );
}

function SettingsForm({ payload, onSaved }: { payload: SettingsPayload; onSaved: () => void }) {
  const current = payload.settings;
  const [values, setValues] = useState<FormValues>(() => toForm(current));
  const [errors, setErrors] = useState<FormErrors>({});
  const [general, setGeneral] = useState<string | null>(null);
  const save = useSubmit();

  const { patch } = toPatch(values, current);
  const dirty = Object.keys(patch).length > 0 || JSON.stringify(values) !== JSON.stringify(toForm(current));

  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]) => {
    setValues((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setGeneral(null);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const { patch: p, errors: localErrors } = toPatch(values, current);
    setErrors(localErrors);
    if (Object.keys(localErrors).length > 0) return;
    if (Object.keys(p).length === 0) return;
    setGeneral(null);
    try {
      await save.run((idempotencyKey) => api.put<SettingsPayload>('/api/settings', p, { idempotencyKey }));
      toast.success('Réglages enregistrés');
      onSaved();
    } catch (err) {
      const issues = fieldIssues(err);
      const mapped: FormErrors = {};
      for (const i of issues) {
        const k = i.path.split('.')[0] as keyof FormValues;
        if (k in values) mapped[k] ??= i.message;
      }
      setErrors(mapped);
      setGeneral(Object.keys(mapped).length > 0 ? null : errorMessage(err));
    }
  };

  const d = payload.defaults;

  return (
    <form onSubmit={submit} className="space-y-6" noValidate>
      <Card>
        <CardHeader>
          <CardTitle>Dossiers</CardTitle>
          <CardDescription>Chemins absolus sur cet ordinateur. Laisser vide pour utiliser les valeurs par défaut.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-5">
          <Field
            id="set-tools-dir"
            label="Dossier des outils MongoDB"
            optional
            error={errors.toolsDir}
            hint={
              <PathState
                status={payload.effective.toolsDir}
                emptyLabel="Recherche automatique (réglages, DATABRIDGE_TOOLS_DIR, PATH, dossiers d’installation standard)."
              />
            }
          >
            <Input
              {...fieldA11y('set-tools-dir', errors.toolsDir, true)}
              value={values.toolsDir}
              onChange={(e) => set('toolsDir', e.target.value)}
              placeholder="Automatique"
              className="font-mono text-[13px]"
              spellCheck={false}
              autoComplete="off"
            />
          </Field>
          <Field
            id="set-backup-dir"
            label="Dossier des sauvegardes"
            optional
            error={errors.backupDir}
            hint={<PathState status={payload.effective.backupDir} emptyLabel="" />}
          >
            <Input
              {...fieldA11y('set-backup-dir', errors.backupDir, true)}
              value={values.backupDir}
              onChange={(e) => set('backupDir', e.target.value)}
              placeholder="Dossier par défaut"
              className="font-mono text-[13px]"
              spellCheck={false}
              autoComplete="off"
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Limites</CardTitle>
          <CardDescription>Limites de simultanéité et de comparaison. Des valeurs plus basses réduisent la charge des serveurs.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-5 sm:grid-cols-2">
          <Field id="set-writes" label="Opérations d’écriture simultanées" error={errors.maxConcurrentWrites} hint={`1 à 4 · par défaut ${d.maxConcurrentWrites}`}>
            <Input
              {...fieldA11y('set-writes', errors.maxConcurrentWrites, true)}
              type="number"
              inputMode="numeric"
              min={1}
              max={4}
              value={values.maxConcurrentWrites}
              onChange={(e) => set('maxConcurrentWrites', e.target.value)}
            />
          </Field>
          <Field id="set-reads" label="Opérations de lecture simultanées" error={errors.maxConcurrentReads} hint={`1 à 8 · par défaut ${d.maxConcurrentReads}`}>
            <Input
              {...fieldA11y('set-reads', errors.maxConcurrentReads, true)}
              type="number"
              inputMode="numeric"
              min={1}
              max={8}
              value={values.maxConcurrentReads}
              onChange={(e) => set('maxConcurrentReads', e.target.value)}
            />
          </Field>
          <Field
            id="set-samples"
            label="Limite d’exemples de la comparaison approfondie"
            error={errors.deepCompareSampleLimit}
            hint={`Différences conservées comme exemples (0 à 100 000) · par défaut ${formatNumber(d.deepCompareSampleLimit)}`}
          >
            <Input
              {...fieldA11y('set-samples', errors.deepCompareSampleLimit, true)}
              type="number"
              inputMode="numeric"
              min={0}
              max={100000}
              value={values.deepCompareSampleLimit}
              onChange={(e) => set('deepCompareSampleLimit', e.target.value)}
            />
          </Field>
          <Field id="set-read-pref" label="Préférence de lecture" hint={`Utilisée pour lire les bases sources · par défaut ${d.readPreference}`}>
            <Select value={values.readPreference} onValueChange={(v) => set('readPreference', v as ReadPreference)}>
              <SelectTrigger id="set-read-pref" className="w-full" aria-describedby="set-read-pref-hint">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {READ_PREFERENCES.map((rp) => (
                  <SelectItem key={rp} value={rp}>
                    {rp}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </CardContent>
      </Card>

      {general && (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {general}
        </p>
      )}

      <div
        className={cn(
          'sticky bottom-4 z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-popover/95 px-4 py-3 shadow-lg backdrop-blur transition-all duration-200',
          dirty ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-2 opacity-0',
        )}
        aria-hidden={!dirty}
      >
        <span className="text-sm text-muted-foreground">Des modifications ne sont pas enregistrées.</span>
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setValues(toForm(current));
              setErrors({});
              setGeneral(null);
            }}
            disabled={save.pending || !dirty}
            tabIndex={dirty ? 0 : -1}
          >
            Abandonner
          </Button>
          <Button type="submit" size="sm" disabled={save.pending || !dirty} tabIndex={dirty ? 0 : -1}>
            {save.pending && <Loader2 className="animate-spin" />}
            Enregistrer les modifications
          </Button>
        </div>
      </div>
    </form>
  );
}
