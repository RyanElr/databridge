'use client';

import { useMemo, useState } from 'react';
import { Link2, ListTree, Loader2, PlugZap } from 'lucide-react';
import { toast } from 'sonner';
import { Field, fieldA11y } from '@/components/common/Field';
import { PasswordInput } from '@/components/common/PasswordInput';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { errorMessage, fieldIssues } from '@/lib/client/api';
import {
  AUTH_MECHANISM_OPTIONS,
  buildConnectionDraft,
  draftHasPassword,
  emptyConnectionForm,
  mapIssuesToFields,
  type AuthMechanismOption,
  type ConnectionFormValues,
  type FieldErrors,
} from '@/lib/client/connectionDraft';
import { connectionsApi } from '@/lib/client/connections';
import { useSubmit } from '@/lib/client/hooks';
import type { ConnectionProfileDTO } from '@/server/types';
import { TestResult, type TestState } from './TestResult';
import { useSecretStoreKind } from './useSecretStoreKind';

/** Création d'une connexion : URI ou champs séparés, test avant enregistrement. */
export function ConnectionFormDialog({
  open,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (connection: ConnectionProfileDTO) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        {/* Remonté à chaque ouverture : formulaire toujours vierge. */}
        {open && <ConnectionForm onCancel={() => onOpenChange(false)} onSaved={onSaved} />}
      </DialogContent>
    </Dialog>
  );
}

function ConnectionForm({ onCancel, onSaved }: { onCancel: () => void; onSaved: (c: ConnectionProfileDTO) => void }) {
  const [values, setValues] = useState<ConnectionFormValues>(emptyConnectionForm);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [general, setGeneral] = useState<string | null>(null);
  const [test, setTest] = useState<TestState>({ kind: 'idle' });
  const [testedSignature, setTestedSignature] = useState<string | null>(null);
  const secretStore = useSecretStoreKind();
  const keyringAvailable = secretStore !== 'session';
  const save = useSubmit();
  const tester = useSubmit();

  const signature = useMemo(() => JSON.stringify(values), [values]);
  const hasPassword = draftHasPassword(values);
  const busy = save.pending || tester.pending;

  const set = <K extends keyof ConnectionFormValues>(key: K, value: ConnectionFormValues[K]) => {
    setValues((prev) => {
      const next = { ...prev, [key]: value };
      // mongodb+srv implique TLS côté serveur : coché par défaut.
      if (key === 'scheme' && value === 'mongodb+srv') next.tlsEnabled = true;
      return next;
    });
    setErrors((prev) => {
      const field = key === 'caFile' ? 'caFile' : key;
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field as keyof FieldErrors];
      return next;
    });
    setGeneral(null);
    // Données modifiées : nouvelle intention, nouvelle Idempotency-Key.
    save.resetKey();
  };

  const prepare = () => {
    const { draft, errors: localErrors } = buildConnectionDraft(values, keyringAvailable);
    setErrors(localErrors);
    return draft;
  };

  const applyApiError = (err: unknown) => {
    const { fields, general: rest } = mapIssuesToFields(fieldIssues(err));
    if (Object.keys(fields).length > 0) setErrors(fields);
    setGeneral(rest.length > 0 ? rest.join(' ') : Object.keys(fields).length > 0 ? null : errorMessage(err));
  };

  const runTest = async () => {
    const draft = prepare();
    if (!draft) return;
    setGeneral(null);
    setTest({ kind: 'running' });
    const sig = signature;
    try {
      await tester.run(async () => {
        const result = await connectionsApi.testDraft(draft);
        if (!result.ok) {
          setTest({ kind: 'failure', message: result.message, ...(result.hint ? { hint: result.hint } : {}) });
        } else {
          setTest({ kind: 'success', result });
          setTestedSignature(sig);
        }
      });
    } catch (err) {
      const issues = fieldIssues(err);
      if (issues.length > 0) {
        setTest({ kind: 'idle' });
        applyApiError(err);
      } else {
        setTest({ kind: 'failure', message: errorMessage(err) });
      }
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const draft = prepare();
    if (!draft) return;
    setGeneral(null);
    try {
      const saved = await save.run((idempotencyKey) => connectionsApi.create(draft, { idempotencyKey }));
      if (!saved) return;
      toast.success('Connexion enregistrée', { description: draft.name });
      onSaved(saved);
    } catch (err) {
      applyApiError(err);
    }
  };

  const testIsCurrent = testedSignature === signature;

  return (
    <form onSubmit={submit} className="grid gap-5" noValidate>
      <DialogHeader>
        <DialogTitle>Nouvelle connexion</DialogTitle>
        <DialogDescription>Se connecter à un serveur MongoDB. Tester la connexion avant de l’enregistrer.</DialogDescription>
      </DialogHeader>

      <Field id="conn-name" label="Nom" error={errors.name}>
        <Input
          {...fieldA11y('conn-name', errors.name)}
          value={values.name}
          onChange={(e) => set('name', e.target.value)}
          placeholder="ex. Cluster de production"
          maxLength={100}
          autoFocus
          autoComplete="off"
        />
      </Field>

      <Tabs value={values.mode} onValueChange={(v) => set('mode', v === 'fields' ? 'fields' : 'uri')}>
        <TabsList className="w-full">
          <TabsTrigger value="uri">
            <Link2 /> Chaîne de connexion
          </TabsTrigger>
          <TabsTrigger value="fields">
            <ListTree /> Champs séparés
          </TabsTrigger>
        </TabsList>

        <TabsContent value="uri" className="grid gap-4 pt-1">
          <Field
            id="conn-uri"
            label="Chaîne de connexion"
            error={errors.uri}
            hint="Un mot de passe inclus ici est conservé à part, jamais dans le profil enregistré."
          >
            <Textarea
              {...fieldA11y('conn-uri', errors.uri, true)}
              value={values.uri}
              onChange={(e) => set('uri', e.target.value)}
              placeholder="mongodb+srv://user@cluster.example.net/?retryWrites=true"
              className="min-h-20 font-mono text-[13px]"
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="conn-uri-password" label="Mot de passe" optional error={errors.password} hint="S’il n’est pas dans la chaîne de connexion.">
              <PasswordInput
                {...fieldA11y('conn-uri-password', errors.password, true)}
                value={values.password}
                onChange={(e) => set('password', e.target.value)}
              />
            </Field>
            <Field id="conn-uri-ca" label="Fichier CA TLS" optional error={errors.caFile} hint="Chemin absolu vers un fichier PEM.">
              <Input
                {...fieldA11y('conn-uri-ca', errors.caFile, true)}
                value={values.caFile}
                onChange={(e) => set('caFile', e.target.value)}
                className="font-mono text-[13px]"
                spellCheck={false}
                autoComplete="off"
              />
            </Field>
          </div>
        </TabsContent>

        <TabsContent value="fields" className="grid gap-4 pt-1">
          <div className="grid gap-4 sm:grid-cols-[10rem_1fr]">
            <Field id="conn-scheme" label="Schéma">
              <Select value={values.scheme} onValueChange={(v) => set('scheme', v === 'mongodb+srv' ? 'mongodb+srv' : 'mongodb')}>
                <SelectTrigger id="conn-scheme" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="mongodb">mongodb://</SelectItem>
                  <SelectItem value="mongodb+srv">mongodb+srv://</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field
              id="conn-hosts"
              label={values.scheme === 'mongodb+srv' ? 'Nom d’hôte' : 'Hôtes'}
              error={errors.hosts}
              hint={values.scheme === 'mongodb+srv' ? 'Un seul nom DNS, sans port.' : 'hôte:port, un par ligne.'}
            >
              <Textarea
                {...fieldA11y('conn-hosts', errors.hosts, true)}
                value={values.hosts}
                onChange={(e) => set('hosts', e.target.value)}
                placeholder={values.scheme === 'mongodb+srv' ? 'cluster.example.net' : 'localhost:27017'}
                className="min-h-9 font-mono text-[13px]"
                rows={1}
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="off"
              />
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="conn-user" label="Nom d’utilisateur" optional error={errors.username}>
              <Input
                {...fieldA11y('conn-user', errors.username)}
                value={values.username}
                onChange={(e) => set('username', e.target.value)}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
              />
            </Field>
            <Field id="conn-password" label="Mot de passe" optional error={errors.password}>
              <PasswordInput
                {...fieldA11y('conn-password', errors.password)}
                value={values.password}
                onChange={(e) => set('password', e.target.value)}
              />
            </Field>
            <Field id="conn-authsource" label="Base d’authentification" optional error={errors.authSource} hint="En général admin.">
              <Input
                {...fieldA11y('conn-authsource', errors.authSource, true)}
                value={values.authSource}
                onChange={(e) => set('authSource', e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Field id="conn-mechanism" label="Mécanisme d’authentification" error={errors.authMechanism}>
              <Select value={values.authMechanism} onValueChange={(v) => set('authMechanism', v as AuthMechanismOption)}>
                <SelectTrigger id="conn-mechanism" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {AUTH_MECHANISM_OPTIONS.map((m) => (
                    <SelectItem key={m} value={m}>
                      {m === 'DEFAULT' ? 'Par défaut' : m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <div className="grid gap-3 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="conn-tls">TLS</Label>
                <p className="text-xs text-muted-foreground">Les certificats invalides sont toujours refusés.</p>
              </div>
              <Switch id="conn-tls" checked={values.tlsEnabled} onCheckedChange={(v) => set('tlsEnabled', v)} />
            </div>
            {values.tlsEnabled && (
              <Field id="conn-ca" label="Fichier CA" optional error={errors.caFile} hint="Chemin absolu vers un fichier PEM.">
                <Input
                  {...fieldA11y('conn-ca', errors.caFile, true)}
                  value={values.caFile}
                  onChange={(e) => set('caFile', e.target.value)}
                  className="font-mono text-[13px]"
                  spellCheck={false}
                  autoComplete="off"
                />
              </Field>
            )}
          </div>
          <Field id="conn-options" label="Options" optional error={errors.options} hint="clé=valeur, une par ligne (ex. replicaSet=rs0).">
            <Textarea
              {...fieldA11y('conn-options', errors.options, true)}
              value={values.options}
              onChange={(e) => set('options', e.target.value)}
              className="min-h-9 font-mono text-[13px]"
              rows={2}
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
            />
          </Field>
        </TabsContent>
      </Tabs>

      <div className="flex items-start gap-3 rounded-lg border bg-muted/20 p-3">
        <Checkbox
          id="conn-keychain"
          checked={values.savePassword && keyringAvailable}
          onCheckedChange={(v) => set('savePassword', v === true)}
          disabled={!hasPassword || !keyringAvailable}
          className="mt-0.5"
        />
        <div className="grid gap-1">
          <Label htmlFor="conn-keychain">Enregistrer le mot de passe dans le trousseau du système</Label>
          <p className="text-xs text-muted-foreground">
            {!keyringAvailable
              ? 'Le trousseau du système n’est pas disponible : le mot de passe est gardé en mémoire jusqu’à l’arrêt de l’application.'
              : !hasPassword
                ? 'Aucun mot de passe saisi.'
                : values.savePassword
                  ? 'Le mot de passe est conservé dans le trousseau du système, jamais dans la base de l’application.'
                  : 'Case décochée : le mot de passe est gardé en mémoire jusqu’à l’arrêt de l’application.'}
          </p>
        </div>
      </div>

      <TestResult state={test} stale={test.kind === 'success' && !testIsCurrent} />

      {general && (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {general}
        </p>
      )}

      <DialogFooter className="sm:items-center sm:justify-between">
        <Button type="button" variant="outline" onClick={runTest} disabled={busy} data-testid="test-connection">
          {tester.pending ? <Loader2 className="animate-spin" /> : <PlugZap />}
          Tester la connexion
        </Button>
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <Button type="button" variant="ghost" onClick={onCancel} disabled={save.pending}>
            Annuler
          </Button>
          <Button type="submit" disabled={busy} data-testid="save-connection">
            {save.pending && <Loader2 className="animate-spin" />}
            {testIsCurrent && test.kind === 'success' ? 'Enregistrer la connexion' : 'Enregistrer sans tester'}
          </Button>
        </div>
      </DialogFooter>
    </form>
  );
}
