'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowLeftRight, GitCompareArrows, Info, Loader2, Play, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { Field, fieldA11y } from '@/components/common/Field';
import { PageHeader } from '@/components/common/Page';
import { OperationsTable } from '@/components/operations/OperationsTable';
import { DBHASH_WARNING, VerifyLevelPicker } from '@/components/operations/VerifyLevelPicker';
import { CollectionPicker, ConnectionSelect, DatabaseSelect, useCollections, useDatabases } from '@/components/pickers/Pickers';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { errorMessage } from '@/lib/client/api';
import { useApiQuery, useSubmit } from '@/lib/client/hooks';
import { compareApi, type CompareBody } from '@/lib/client/operations';
import { useConnections } from '@/lib/client/useShared';
import type { SettingsPayload } from '@/lib/system';
import type { CollectionSummary, CompareLevel } from '@/server/types';

export function CompareView() {
  const [offset, setOffset] = useState(0);
  return (
    <>
      <PageHeader
        title="Comparaison"
        description="Comparer deux bases, en lecture seule des deux côtés : collections, décomptes, index, validateurs, options et, sur demande, contenu."
      />
      <CompareForm />
      <section className="mt-10 space-y-3">
        <h2 className="text-sm font-semibold">Historique des comparaisons</h2>
        <OperationsTable
          type="compare"
          offset={offset}
          onOffsetChange={setOffset}
          empty={{
            icon: GitCompareArrows,
            title: 'Aucune comparaison pour l’instant',
            description: 'Les comparaisons lancées apparaissent ici avec leur rapport.',
          }}
        />
      </section>
    </>
  );
}

function SidePicker({
  label,
  idPrefix,
  conn,
  db,
  onConn,
  onDb,
  connections,
}: {
  label: string;
  idPrefix: string;
  conn: string | null;
  db: string | null;
  onConn: (v: string) => void;
  onDb: (v: string) => void;
  connections: ReturnType<typeof useConnections>;
}) {
  const dbs = useDatabases(conn);
  return (
    <div className="min-w-0 flex-1 space-y-3 rounded-lg border bg-card p-4" data-side={idPrefix}>
      <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{label}</p>
      <Field id={`${idPrefix}-conn`} label="Connexion">
        <ConnectionSelect id={`${idPrefix}-conn`} connections={connections} value={conn} onChange={onConn} />
      </Field>
      <Field id={`${idPrefix}-db`} label="Base">
        <DatabaseSelect id={`${idPrefix}-db`} databases={conn ? dbs : null} value={db} onChange={onDb} />
      </Field>
    </div>
  );
}

function CompareForm() {
  const router = useRouter();
  const connections = useConnections();
  const settings = useApiQuery<SettingsPayload>('/api/settings');
  const [aConn, setAConn] = useState<string | null>(null);
  const [aDb, setADb] = useState<string | null>(null);
  const [bConn, setBConn] = useState<string | null>(null);
  const [bDb, setBDb] = useState<string | null>(null);
  const [mode, setMode] = useState<'all' | 'some'>('all');
  const [picked, setPicked] = useState<{ key: string; names: Set<string> } | null>(null);
  const [level, setLevel] = useState<CompareLevel>('quick');
  const [fieldPaths, setFieldPaths] = useState(true);
  const [sampleLimitRaw, setSampleLimit] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmit();

  const aCols = useCollections(mode === 'some' ? aConn : null, aDb);
  const bCols = useCollections(mode === 'some' ? bConn : null, bDb);
  // Union des collections des deux côtés (une collection absente d'un côté est signalée par le rapport).
  const union = useMemo(() => {
    const map = new Map<string, CollectionSummary>();
    for (const c of [...(aCols.data ?? []), ...(bCols.data ?? [])]) if (!map.has(c.name)) map.set(c.name, c);
    return [...map.values()].sort((x, y) => x.name.localeCompare(y.name));
  }, [aCols.data, bCols.data]);
  const unionState = {
    ...aCols,
    status: aCols.status === 'error' ? aCols.status : bCols.status,
    data: aCols.data && bCols.data ? union : null,
    error: aCols.error ?? bCols.error,
    reload: () => {
      aCols.reload();
      bCols.reload();
    },
  } as typeof aCols;
  const key = `${aConn}:${aDb}:${bConn}:${bDb}`;
  const selected = picked && picked.key === key ? picked.names : new Set(union.map((c) => c.name));

  const defaultLimit = settings.data?.settings.deepCompareSampleLimit ?? 1000;
  const sampleLimitStr = sampleLimitRaw ?? String(defaultLimit);
  const sampleLimit = Number(sampleLimitStr);
  const sampleError = !Number.isInteger(sampleLimit) || sampleLimit < 0 || sampleLimit > 100_000 ? 'Entre 0 et 100 000.' : undefined;
  const same = aConn !== null && aConn === bConn && aDb === bDb;

  const valid = !!aConn && !!aDb && !!bConn && !!bDb && !same && (mode === 'all' || selected.size > 0) && !sampleError;

  const start = async () => {
    if (!valid || !aConn || !aDb || !bConn || !bDb) return;
    setError(null);
    const collections = mode === 'some' ? [...selected].sort() : undefined;
    const body: CompareBody = {
      a: { connectionId: aConn, db: aDb, ...(collections ? { collections } : {}) },
      b: { connectionId: bConn, db: bDb, ...(collections ? { collections } : {}) },
      level,
      fieldPaths: level !== 'quick' && fieldPaths,
      // Envoyé seulement si l'utilisateur l'a modifié : sinon le réglage serveur s'applique.
      ...(sampleLimitRaw !== null && sampleLimit !== defaultLimit ? { sampleLimit } : {}),
    };
    try {
      const res = await submit.run((idempotencyKey) => compareApi.start(body, { idempotencyKey }));
      if (!res) return;
      toast.success('Comparaison lancée', { description: `${aDb} ↔ ${bDb}` });
      router.push(`/compare/${encodeURIComponent(res.opId)}`);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 md:flex-row md:items-stretch">
        <SidePicker
          label="Base A"
          idPrefix="cmp-a"
          conn={aConn}
          db={aDb}
          onConn={(v) => {
            setAConn(v);
            setADb(null);
          }}
          onDb={setADb}
          connections={connections}
        />
        <div className="flex items-center justify-center text-muted-foreground">
          <ArrowLeftRight className="size-4 rotate-90 md:rotate-0" aria-hidden />
        </div>
        <SidePicker
          label="Base B"
          idPrefix="cmp-b"
          conn={bConn}
          db={bDb}
          onConn={(v) => {
            setBConn(v);
            setBDb(null);
          }}
          onDb={setBDb}
          connections={connections}
        />
      </div>
      {same && <p className="text-sm text-destructive">Choisir deux bases différentes.</p>}

      <section className="space-y-3 rounded-lg border bg-card p-4 sm:p-5">
        <h2 className="text-sm font-semibold">Collections</h2>
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex cursor-pointer items-center gap-2">
            <input type="radio" name="cmp-mode" checked={mode === 'all'} onChange={() => setMode('all')} className="accent-[var(--primary)]" />
            Toutes les collections
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <input type="radio" name="cmp-mode" checked={mode === 'some'} onChange={() => setMode('some')} className="accent-[var(--primary)]" />
            Choisir les collections (mêmes noms des deux côtés)
          </label>
        </div>
        {mode === 'some' && (aConn && aDb && bConn && bDb ? (
          <CollectionPicker state={unionState} selected={selected} onChange={(names) => setPicked({ key, names })} />
        ) : (
          <p className="text-sm text-muted-foreground">Choisir d’abord les deux bases.</p>
        ))}
      </section>

      <section className="space-y-3 rounded-lg border bg-card p-4 sm:p-5">
        <h2 className="text-sm font-semibold">Niveau</h2>
        <VerifyLevelPicker value={level} onChange={setLevel} context="compare" />
        {level === 'quick' && (
          <Alert>
            <Info />
            <AlertTitle>Une comparaison rapide ne prouve pas que les bases sont identiques</AlertTitle>
            <AlertDescription>
              <p>
                Des métadonnées et des décomptes concordants sont signalés comme «&nbsp;non vérifié&nbsp;». Utiliser le niveau Empreinte
                (dbHash) ou Approfondie pour prouver un contenu identique.
              </p>
            </AlertDescription>
          </Alert>
        )}
        {level === 'hash' && (
          <Alert variant="warning" data-testid="compare-hash-warning">
            <TriangleAlert />
            <AlertTitle>Le niveau Empreinte (dbHash) exécute dbHash sur la base A et sur la base B</AlertTitle>
            <AlertDescription>
              <p>{DBHASH_WARNING} Le niveau Approfondie compare le contenu par des lectures ordinaires, sans aucun verrou.</p>
            </AlertDescription>
          </Alert>
        )}
        {level !== 'quick' && (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex items-center gap-3">
              <Switch id="cmp-fp" checked={fieldPaths} onCheckedChange={setFieldPaths} />
              <Label htmlFor="cmp-fp" className="font-normal">
                Enregistrer les chemins des champs différents (jamais leurs valeurs)
              </Label>
            </div>
            <Field id="cmp-limit" label="Limite d’exemples" hint="Nombre maximal d’exemples d’_id conservés dans le rapport." error={sampleError}>
              <Input {...fieldA11y('cmp-limit', sampleError, true)} type="number" min={0} max={100000} value={sampleLimitStr} onChange={(e) => setSampleLimit(e.target.value)} />
            </Field>
          </div>
        )}
      </section>

      {error && (
        <Alert variant="destructive">
          <AlertTitle>La comparaison n’a pas pu être lancée</AlertTitle>
          <AlertDescription>
            <p>{error}</p>
          </AlertDescription>
        </Alert>
      )}
      <div className="flex justify-end">
        <Button onClick={() => void start()} disabled={!valid || submit.pending} data-testid="start-compare">
          {submit.pending ? <Loader2 className="animate-spin" /> : <Play />} Comparer
        </Button>
      </div>
    </div>
  );
}
