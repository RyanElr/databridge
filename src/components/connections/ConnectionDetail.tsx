'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronLeft, Database, Pencil, PlugZap, Trash2 } from 'lucide-react';
import { ErrorState } from '@/components/common/ErrorState';
import { KeyValue, KeyValueList } from '@/components/common/KeyValue';
import { PageHeader } from '@/components/common/Page';
import { CardSkeleton } from '@/components/common/Skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiClientError } from '@/lib/client/api';
import { connectionAddress, connectionsApi } from '@/lib/client/connections';
import { formatDateTime, formatRelative } from '@/lib/client/format';
import { useAsyncQuery } from '@/lib/client/hooks';
import type { ConnectionProfileDTO } from '@/server/types';
import { ConnectionEditDialog } from './ConnectionEditDialog';
import { DeleteConnectionDialog } from './DeleteConnectionDialog';
import { SecretStorageBadge } from './SecretStorageBadge';
import { TestResult } from './TestResult';
import { useConnectionTest } from './useConnectionTest';

export function ConnectionDetail({ id }: { id: string }) {
  const router = useRouter();
  const query = useAsyncQuery<ConnectionProfileDTO>(`connection:${id}`, (signal) => connectionsApi.get(id, { signal }));
  const { states, runTest } = useConnectionTest(query.reload);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const back = (
    <Link href="/connections" className="inline-flex items-center gap-1 hover:text-foreground">
      <ChevronLeft className="size-3.5" aria-hidden /> Connexions
    </Link>
  );

  if (query.data === null) {
    if (query.status === 'error') {
      const notFound = query.error instanceof ApiClientError && query.error.status === 404;
      return (
        <>
          <PageHeader eyebrow={back} title={notFound ? 'Connexion introuvable' : 'Connexion'} />
          <ErrorState
            error={query.error}
            title={notFound ? 'Cette connexion n’existe pas ou a été supprimée' : 'Impossible de charger la connexion'}
            onRetry={notFound ? undefined : query.reload}
          />
        </>
      );
    }
    return (
      <>
        <PageHeader eyebrow={back} title="Connexion" />
        <CardSkeleton />
      </>
    );
  }

  const c = query.data;
  const test = states[c.id] ?? { kind: 'idle' as const };
  const identity = c.lastIdentity;

  return (
    <>
      <PageHeader
        eyebrow={back}
        title={c.name}
        description={<span className="font-mono text-xs">{connectionAddress(c)}</span>}
        actions={
          <>
            <Button variant="outline" onClick={() => void runTest(c.id, c.name)} disabled={test.kind === 'running'}>
              <PlugZap /> Tester
            </Button>
            <Button variant="outline" asChild>
              <Link href={`/explorer?connection=${encodeURIComponent(c.id)}`}>
                <Database /> Explorer
              </Link>
            </Button>
            <Button variant="outline" size="icon" onClick={() => setEditOpen(true)} aria-label="Modifier la connexion">
              <Pencil />
            </Button>
            <Button variant="outline" size="icon" onClick={() => setDeleteOpen(true)} aria-label="Supprimer la connexion" className="text-destructive hover:text-destructive">
              <Trash2 />
            </Button>
          </>
        }
      />

      <TestResult state={test} className="mb-6" />

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Profil</CardTitle>
            <CardDescription>Réglages enregistrés. Le mot de passe n’est jamais affiché.</CardDescription>
          </CardHeader>
          <CardContent>
            <KeyValueList>
              <KeyValue label="Mode de saisie">{c.mode === 'uri' ? 'Chaîne de connexion' : 'Champs séparés'}</KeyValue>
              <KeyValue label="Schéma" mono>
                {c.scheme}
              </KeyValue>
              <KeyValue label={c.hosts.length > 1 ? 'Hôtes' : 'Hôte'} mono>
                {c.hosts.length > 0 ? c.hosts.join(', ') : '—'}
              </KeyValue>
              <KeyValue label="Nom d’utilisateur" mono>
                {c.username ?? '—'}
              </KeyValue>
              <KeyValue label="Base d’authentification" mono>
                {c.authSource ?? '—'}
              </KeyValue>
              <KeyValue label="Mécanisme d’authentification">{c.authMechanism ?? 'Par défaut'}</KeyValue>
              <KeyValue label="TLS">
                {c.tls.enabled ? (
                  <span>
                    Activé{c.tls.caFile && <span className="block font-mono text-xs text-muted-foreground">{c.tls.caFile}</span>}
                  </span>
                ) : (
                  'Désactivé'
                )}
              </KeyValue>
              <KeyValue label="Mot de passe">
                <SecretStorageBadge connection={c} />
              </KeyValue>
              {Object.keys(c.options).length > 0 && (
                <KeyValue label="Options">
                  <div className="flex flex-wrap gap-1">
                    {Object.entries(c.options).map(([k, v]) => (
                      <Badge key={k} variant="outline" className="font-mono">
                        {k}={v}
                      </Badge>
                    ))}
                  </div>
                </KeyValue>
              )}
            </KeyValueList>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Identité du serveur</CardTitle>
            <CardDescription>Relevée lors du dernier test réussi. Sert à détecter deux connexions qui désignent le même serveur.</CardDescription>
          </CardHeader>
          <CardContent>
            <KeyValueList>
              <KeyValue label="Dernier test">{c.lastTestedAt ? `${formatRelative(c.lastTestedAt)} · ${formatDateTime(c.lastTestedAt)}` : 'Jamais'}</KeyValue>
              {identity ? (
                <>
                  <KeyValue label="Replica set" mono>
                    {identity.setName ?? '—'}
                  </KeyValue>
                  <KeyValue label="Type">{identity.isMongos ? 'mongos (cluster shardé)' : identity.setName ? 'Membre d’un replica set' : 'Serveur autonome'}</KeyValue>
                  <KeyValue label="Membres" mono>
                    {identity.hosts.length > 0 ? identity.hosts.join(', ') : '—'}
                  </KeyValue>
                  <KeyValue label="Primary" mono>
                    {identity.primary ?? '—'}
                  </KeyValue>
                </>
              ) : (
                <KeyValue label="Identité">Pas encore relevée. Lancer un test.</KeyValue>
              )}
              <KeyValue label="Créée le">{formatDateTime(c.createdAt)}</KeyValue>
              <KeyValue label="Modifiée le">{formatDateTime(c.updatedAt)}</KeyValue>
            </KeyValueList>
          </CardContent>
        </Card>
      </div>

      <ConnectionEditDialog
        connection={c}
        open={editOpen}
        onOpenChange={setEditOpen}
        onSaved={() => {
          setEditOpen(false);
          query.reload();
        }}
      />
      <DeleteConnectionDialog
        connection={c}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onDeleted={() => router.push('/connections')}
      />
    </>
  );
}
