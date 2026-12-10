'use client';

import { useMemo, useState } from 'react';
import { Loader2, Pencil, Undo2 } from 'lucide-react';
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
import { errorMessage, fieldIssues } from '@/lib/client/api';
import { addressChanged, buildAddressPatch, formFromProfile } from '@/lib/client/connectionAddress';
import { mapIssuesToFields, type ConnectionFormValues, type FieldErrors } from '@/lib/client/connectionDraft';
import { connectionAddress, connectionsApi } from '@/lib/client/connections';
import { useSubmit } from '@/lib/client/hooks';
import type { ConnectionProfileDTO } from '@/server/types';
import { AddressFields } from './AddressFields';
import { SecretStorageBadge } from './SecretStorageBadge';
import { useSecretStoreKind } from './useSecretStoreKind';

/**
 * Modification d'une connexion enregistrée : nom, mot de passe (PATCH / PUT secret) et adresse
 * (PATCH avec `mode` : mêmes validations qu'à la création ; refusé si une opération l'utilise).
 */
export function ConnectionEditDialog({
  connection,
  open,
  onOpenChange,
  onSaved,
}: {
  connection: ConnectionProfileDTO;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        {open && <EditForm connection={connection} onCancel={() => onOpenChange(false)} onSaved={onSaved} />}
      </DialogContent>
    </Dialog>
  );
}

function EditForm({ connection, onCancel, onSaved }: { connection: ConnectionProfileDTO; onCancel: () => void; onSaved: () => void }) {
  const [name, setName] = useState(connection.name);
  const [password, setPassword] = useState('');
  const [saveInKeychain, setSaveInKeychain] = useState(connection.secretStorage === 'keyring');
  const [nameError, setNameError] = useState<string | undefined>();
  const [general, setGeneral] = useState<string | null>(null);
  const secretStore = useSecretStoreKind();
  const keyringAvailable = secretStore !== 'session';
  const save = useSubmit();
  const forget = useSubmit();
  const initialAddress = useMemo(() => formFromProfile(connection), [connection]);
  const [editAddress, setEditAddress] = useState(false);
  const [address, setAddress] = useState<ConnectionFormValues>(initialAddress);
  const [addressErrors, setAddressErrors] = useState<FieldErrors>({});
  // Décochée par défaut : un mot de passe enregistré ne part pas vers une nouvelle adresse sans décision explicite.
  const [keepPassword, setKeepPassword] = useState(false);

  const trimmed = name.trim();
  const nameChanged = trimmed !== connection.name;
  const storageTarget = saveInKeychain && keyringAvailable ? 'keyring' : 'session';
  const storageChanged = password.length === 0 && connection.hasSecret && storageTarget !== connection.secretStorage;
  const addressDirty = editAddress && addressChanged(address, initialAddress);
  const dirty = nameChanged || password.length > 0 || storageChanged || addressDirty;
  // Le mot de passe se saisit si la connexion (ou la nouvelle adresse) a un utilisateur.
  const hasUser = editAddress ? address.mode === 'uri' || address.username.trim().length > 0 : !!connection.username || connection.hasSecret;

  const setAddressField = <K extends keyof ConnectionFormValues>(key: K, value: ConnectionFormValues[K]) => {
    setAddress((prev) => ({ ...prev, [key]: value }));
    setAddressErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key as keyof FieldErrors];
      return next;
    });
    setGeneral(null);
    save.resetKey();
  };

  const applyError = (err: unknown) => {
    const { fields, general: rest } = mapIssuesToFields(fieldIssues(err));
    if (fields.name) setNameError(fields.name);
    const { name: _name, ...addressFields } = fields;
    void _name;
    setAddressErrors(addressFields);
    const hasFields = Object.keys(fields).length > 0;
    setGeneral(rest.length > 0 ? rest.join(' ') : hasFields ? null : errorMessage(err));
  };

  const submitAddress = async () => {
    const { patch, errors } = buildAddressPatch(
      { ...address, name: trimmed, password, savePassword: saveInKeychain },
      keyringAvailable,
    );
    if (errors.name) setNameError(errors.name);
    setAddressErrors(errors);
    if (!patch) return;
    // Seul changement du mot de passe enregistré : son emplacement (case du trousseau).
    if (storageChanged && patch.secretStorage === undefined) patch.secretStorage = storageTarget;
    const body = keepPassword && password.length === 0 && connection.hasSecret ? { ...patch, keepPassword: true } : patch;
    try {
      const result = await save.run((idempotencyKey) => connectionsApi.update(connection.id, body, { idempotencyKey }));
      if (result?.passwordCleared) {
        toast.warning('Adresse de la connexion modifiée, mot de passe enregistré supprimé', {
          description: 'La nouvelle adresse utilise un autre serveur ou un autre réglage de sécurité : saisir de nouveau le mot de passe, puis tester la connexion.',
        });
      } else {
        toast.success('Adresse de la connexion modifiée', { description: 'Tester la connexion pour confirmer le nouveau serveur.' });
      }
      onSaved();
    } catch (err) {
      applyError(err);
    }
  };
  const busy = save.pending || forget.pending;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (trimmed.length === 0) {
      setNameError('Le nom est obligatoire.');
      return;
    }
    if (!dirty) return;
    setGeneral(null);
    if (addressDirty) {
      await submitAddress();
      return;
    }
    try {
      await save.run(async (idempotencyKey) => {
        if (nameChanged || storageChanged) {
          await connectionsApi.update(
            connection.id,
            { ...(nameChanged ? { name: trimmed } : {}), ...(storageChanged ? { secretStorage: storageTarget } : {}) },
            { idempotencyKey },
          );
        }
        if (password.length > 0) {
          await connectionsApi.setSecret(connection.id, { password, secretStorage: storageTarget }, { idempotencyKey: `${idempotencyKey}-secret` });
        }
      });
      toast.success('Connexion modifiée', { description: trimmed });
      onSaved();
    } catch (err) {
      applyError(err);
    }
  };

  const forgetPassword = async () => {
    setGeneral(null);
    try {
      await forget.run(() => connectionsApi.forgetSecret(connection.id));
      toast.success('Mot de passe enregistré supprimé');
      onSaved();
    } catch (err) {
      setGeneral(errorMessage(err));
    }
  };

  return (
    <form onSubmit={submit} className="grid gap-5" noValidate>
      <DialogHeader>
        <DialogTitle>Modifier la connexion</DialogTitle>
        <DialogDescription>Renommer la connexion, changer son mot de passe ou son adresse.</DialogDescription>
      </DialogHeader>

      <Field id="edit-name" label="Nom" error={nameError}>
        <Input
          {...fieldA11y('edit-name', nameError)}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setNameError(undefined);
            save.resetKey();
          }}
          maxLength={100}
          autoComplete="off"
        />
      </Field>

      <div className="grid gap-2">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium">Adresse</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-mr-2"
            data-testid="edit-address-toggle"
            onClick={() => {
              setEditAddress((v) => !v);
              setAddress(initialAddress);
              setKeepPassword(false);
              setAddressErrors({});
              setGeneral(null);
              save.resetKey();
            }}
            disabled={busy}
          >
            {editAddress ? <Undo2 /> : <Pencil />}
            {editAddress ? 'Garder l’adresse actuelle' : 'Changer l’adresse'}
          </Button>
        </div>
        <p className="rounded-md border bg-muted/30 px-3 py-2 font-mono text-[13px] break-all text-muted-foreground">{connectionAddress(connection)}</p>
        {editAddress && (
          <div className="grid gap-3 rounded-lg border p-3" data-testid="address-editor">
            <p className="text-xs text-muted-foreground">
              Validée comme une nouvelle connexion. Le résultat du dernier test est effacé, et la modification est refusée tant qu’une
              opération utilise cette connexion. Sans nouveau mot de passe, celui qui est enregistré est supprimé si les hôtes, le schéma,
              TLS ou le mécanisme d’authentification changent (ou si le nom d’utilisateur est retiré), sauf choix contraire ci-dessous.
            </p>
            <AddressFields values={address} errors={addressErrors} onChange={setAddressField} />
            {connection.hasSecret && hasUser && password.length === 0 && (
              <div className="flex items-start gap-3" data-testid="keep-password">
                <Checkbox
                  id="edit-keep-password"
                  checked={keepPassword}
                  onCheckedChange={(v) => {
                    setKeepPassword(v === true);
                    save.resetKey();
                  }}
                  className="mt-0.5"
                />
                <div className="grid gap-1">
                  <Label htmlFor="edit-keep-password">Garder le mot de passe enregistré pour la nouvelle adresse</Label>
                  <p className="text-xs text-muted-foreground">
                    Uniquement si le nouveau serveur est de confiance : le mot de passe enregistré lui sera envoyé. Case décochée, il est
                    supprimé quand le serveur ou ses réglages de sécurité changent.
                  </p>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="grid gap-3 rounded-lg border p-3">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium">Mot de passe</span>
          <SecretStorageBadge connection={connection} />
        </div>
        {!hasUser ? (
          <p className="text-xs text-muted-foreground">Cette connexion n’a pas de nom d’utilisateur ; elle n’utilise donc pas de mot de passe.</p>
        ) : (
          <>
            <Field id="edit-password" label={connection.hasSecret ? 'Remplacer le mot de passe' : 'Définir le mot de passe'} optional error={addressErrors.password}>
              <PasswordInput
                id="edit-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  save.resetKey();
                }}
              />
            </Field>
            <div className="flex items-start gap-3">
              <Checkbox
                id="edit-keychain"
                checked={saveInKeychain && keyringAvailable}
                onCheckedChange={(v) => {
                  setSaveInKeychain(v === true);
                  save.resetKey();
                }}
                disabled={!keyringAvailable || (password.length === 0 && !connection.hasSecret)}
                className="mt-0.5"
              />
              <div className="grid gap-1">
                <Label htmlFor="edit-keychain">Enregistrer le mot de passe dans le trousseau du système</Label>
                <p className="text-xs text-muted-foreground">
                  {keyringAvailable
                    ? 'Case décochée : le mot de passe est gardé en mémoire jusqu’à l’arrêt de l’application.'
                    : 'Le trousseau du système n’est pas disponible : le mot de passe est gardé en mémoire jusqu’à l’arrêt de l’application.'}
                </p>
              </div>
            </div>
          </>
        )}
        {connection.hasSecret && (
          <div>
            <Button type="button" variant="ghost" size="sm" className="-ml-2 text-destructive hover:text-destructive" onClick={forgetPassword} disabled={busy}>
              {forget.pending && <Loader2 className="animate-spin" />}
              Oublier le mot de passe enregistré
            </Button>
          </div>
        )}
      </div>

      {general && (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {general}
        </p>
      )}

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
          Annuler
        </Button>
        <Button type="submit" disabled={busy || !dirty}>
          {save.pending && <Loader2 className="animate-spin" />}
          Enregistrer les modifications
        </Button>
      </DialogFooter>
    </form>
  );
}
