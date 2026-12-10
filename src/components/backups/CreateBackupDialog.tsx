'use client';

import { useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Field } from '@/components/common/Field';
import {
  CollectionPicker,
  ConnectionSelect,
  DatabaseSelect,
  useCollections,
  useDatabases,
} from '@/components/pickers/Pickers';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { errorMessage } from '@/lib/client/api';
import { useSubmit } from '@/lib/client/hooks';
import { backupsApi } from '@/lib/client/operations';
import { useConnections, useToolsReadiness } from '@/lib/client/useShared';
import type { ReadPreferenceMode } from '@/server/types';

const READ_PREFS: ReadPreferenceMode[] = ['primary', 'primaryPreferred', 'secondary', 'secondaryPreferred', 'nearest'];

/** Nouvelle sauvegarde (mongodump --archive --gzip) d'une base ou d'une sélection de collections. */
export function CreateBackupDialog({
  open,
  onOpenChange,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStarted: (opId: string) => void;
}) {
  const connections = useConnections();
  const tools = useToolsReadiness();
  const [conn, setConn] = useState<string | null>(null);
  const [db, setDb] = useState<string | null>(null);
  const [mode, setMode] = useState<'all' | 'some'>('all');
  const [selection, setSelection] = useState<{ key: string; names: Set<string> } | null>(null);
  const [readPref, setReadPref] = useState<'default' | ReadPreferenceMode>('default');
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmit();

  const dbs = useDatabases(open ? conn : null);
  const cols = useCollections(open && mode === 'some' ? conn : null, db);
  const key = `${conn}:${db}`;
  const allNames = useMemo(() => (cols.data ?? []).map((c) => c.name), [cols.data]);
  const selected = selection && selection.key === key ? selection.names : new Set(allNames);

  const canSubmit = !!conn && !!db && (mode === 'all' || selected.size > 0) && tools.ready !== false && !submit.pending;

  const start = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!conn || !db || !canSubmit) return;
    setError(null);
    try {
      const res = await submit.run((idempotencyKey) =>
        backupsApi.create(
          {
            connectionId: conn,
            db,
            collections: mode === 'all' ? 'all' : [...selected].sort(),
            tuning: readPref === 'default' ? {} : { readPreference: readPref },
          },
          { idempotencyKey },
        ),
      );
      if (!res) return;
      toast.success('Sauvegarde lancée', { description: db });
      onStarted(res.opId);
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !submit.pending && onOpenChange(o)}>
      <DialogContent className="sm:max-w-2xl">
        <form onSubmit={start} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Nouvelle sauvegarde</DialogTitle>
            <DialogDescription>
              Crée une archive mongodump compressée, avec sa somme de contrôle SHA-256. La base est seulement lue.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="bk-conn" label="Connexion">
              <ConnectionSelect
                id="bk-conn"
                connections={connections}
                value={conn}
                onChange={(v) => {
                  setConn(v);
                  setDb(null);
                }}
              />
            </Field>
            <Field id="bk-db" label="Base">
              <DatabaseSelect id="bk-db" databases={conn ? dbs : null} value={db} onChange={setDb} />
            </Field>
          </div>
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-medium">Collections</legend>
            <div className="flex flex-wrap gap-4 text-sm">
              {(['all', 'some'] as const).map((m) => (
                <label key={m} className="flex cursor-pointer items-center gap-2">
                  <input type="radio" name="bk-mode" value={m} checked={mode === m} onChange={() => setMode(m)} className="accent-[var(--primary)]" />
                  {m === 'all' ? 'Toutes les collections' : 'Choisir les collections'}
                </label>
              ))}
            </div>
            {mode === 'some' && db && conn && (
              <CollectionPicker state={cols} selected={selected} onChange={(names) => setSelection({ key, names })} />
            )}
          </fieldset>
          <div className="grid gap-1.5 sm:max-w-xs">
            <Label htmlFor="bk-rp">Préférence de lecture</Label>
            <Select value={readPref} onValueChange={(v) => setReadPref(v as typeof readPref)}>
              <SelectTrigger id="bk-rp" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="default">Par défaut (selon les réglages)</SelectItem>
                {READ_PREFS.map((r) => (
                  <SelectItem key={r} value={r}>
                    {r}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {tools.ready === false && <p className="text-sm text-warning">{tools.reason}</p>}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submit.pending}>
              Annuler
            </Button>
            <Button type="submit" disabled={!canSubmit} data-testid="start-backup">
              {submit.pending && <Loader2 className="animate-spin" />}
              Lancer la sauvegarde
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
