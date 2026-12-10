'use client';

import { Link2, ListTree } from 'lucide-react';
import { Field, fieldA11y } from '@/components/common/Field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { AUTH_MECHANISM_OPTIONS, type AuthMechanismOption, type ConnectionFormValues, type FieldErrors } from '@/lib/client/connectionDraft';

/**
 * Champs d'adresse d'une connexion existante (URI ou champs séparés), sans le mot de passe :
 * celui-ci reste dans la section « Mot de passe » du dialogue de modification.
 */
export function AddressFields({
  values,
  errors,
  onChange,
}: {
  values: ConnectionFormValues;
  errors: FieldErrors;
  onChange: <K extends keyof ConnectionFormValues>(key: K, value: ConnectionFormValues[K]) => void;
}) {
  return (
    <Tabs value={values.mode} onValueChange={(v) => onChange('mode', v === 'fields' ? 'fields' : 'uri')}>
      <TabsList className="w-full">
        <TabsTrigger value="uri">
          <Link2 /> Chaîne de connexion
        </TabsTrigger>
        <TabsTrigger value="fields">
          <ListTree /> Champs séparés
        </TabsTrigger>
      </TabsList>

      <TabsContent value="uri" className="grid gap-4 pt-1">
        <Field id="edit-uri" label="Chaîne de connexion" error={errors.uri} hint="Un mot de passe inclus ici remplace celui qui est enregistré.">
          <Textarea
            {...fieldA11y('edit-uri', errors.uri, true)}
            value={values.uri}
            onChange={(e) => onChange('uri', e.target.value)}
            className="min-h-20 font-mono text-[13px]"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
          />
        </Field>
        <Field id="edit-uri-ca" label="Fichier CA TLS" optional error={errors.caFile} hint="Chemin absolu vers un fichier PEM.">
          <Input
            {...fieldA11y('edit-uri-ca', errors.caFile, true)}
            value={values.caFile}
            onChange={(e) => onChange('caFile', e.target.value)}
            className="font-mono text-[13px]"
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
      </TabsContent>

      <TabsContent value="fields" className="grid gap-4 pt-1">
        <div className="grid gap-4 sm:grid-cols-[10rem_1fr]">
          <Field id="edit-scheme" label="Schéma">
            <Select
              value={values.scheme}
              onValueChange={(v) => {
                onChange('scheme', v === 'mongodb+srv' ? 'mongodb+srv' : 'mongodb');
                if (v === 'mongodb+srv') onChange('tlsEnabled', true);
              }}
            >
              <SelectTrigger id="edit-scheme" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="mongodb">mongodb://</SelectItem>
                <SelectItem value="mongodb+srv">mongodb+srv://</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field
            id="edit-hosts"
            label={values.scheme === 'mongodb+srv' ? 'Nom d’hôte' : 'Hôtes'}
            error={errors.hosts}
            hint={values.scheme === 'mongodb+srv' ? 'Un seul nom DNS, sans port.' : 'hôte:port, un par ligne.'}
          >
            <Textarea
              {...fieldA11y('edit-hosts', errors.hosts, true)}
              value={values.hosts}
              onChange={(e) => onChange('hosts', e.target.value)}
              className="min-h-9 font-mono text-[13px]"
              rows={1}
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
            />
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field id="edit-user" label="Nom d’utilisateur" optional error={errors.username}>
            <Input
              {...fieldA11y('edit-user', errors.username)}
              value={values.username}
              onChange={(e) => onChange('username', e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
          </Field>
          <Field id="edit-authsource" label="Base d’authentification" optional error={errors.authSource}>
            <Input
              {...fieldA11y('edit-authsource', errors.authSource)}
              value={values.authSource}
              onChange={(e) => onChange('authSource', e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field id="edit-mechanism" label="Mécanisme d’authentification" error={errors.authMechanism}>
            <Select value={values.authMechanism} onValueChange={(v) => onChange('authMechanism', v as AuthMechanismOption)}>
              <SelectTrigger id="edit-mechanism" className="w-full">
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
            <Label htmlFor="edit-tls">TLS</Label>
            <Switch id="edit-tls" checked={values.tlsEnabled} onCheckedChange={(v) => onChange('tlsEnabled', v)} />
          </div>
          {values.tlsEnabled && (
            <Field id="edit-ca" label="Fichier CA" optional error={errors.caFile} hint="Chemin absolu vers un fichier PEM.">
              <Input
                {...fieldA11y('edit-ca', errors.caFile, true)}
                value={values.caFile}
                onChange={(e) => onChange('caFile', e.target.value)}
                className="font-mono text-[13px]"
                spellCheck={false}
                autoComplete="off"
              />
            </Field>
          )}
        </div>
        <Field id="edit-options" label="Options" optional error={errors.options} hint="clé=valeur, une par ligne (ex. replicaSet=rs0).">
          <Textarea
            {...fieldA11y('edit-options', errors.options, true)}
            value={values.options}
            onChange={(e) => onChange('options', e.target.value)}
            className="min-h-9 font-mono text-[13px]"
            rows={2}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
          />
        </Field>
      </TabsContent>
    </Tabs>
  );
}
