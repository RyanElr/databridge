'use client';

import { useId, useRef, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, FileArchive, Loader2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import { errorMessage, isAbortError, newIdempotencyKey } from '@/lib/client/api';
import { formatBytes, formatPercent } from '@/lib/client/format';
import type { ImportResult } from '@/lib/client/operations';
import { uploadArchive, type UploadHandle, type UploadProgress } from '@/lib/client/transfer';
import { InspectionSummary } from './InspectionSummary';

type Phase =
  | { kind: 'idle' }
  | { kind: 'uploading'; progress: UploadProgress }
  | { kind: 'inspecting' }
  | { kind: 'done'; result: ImportResult }
  | { kind: 'error'; message: string };

/**
 * Import d'une archive locale `mongodump --archive --gzip` : progression RÉELLE de l'envoi,
 * puis inspection par le serveur (SHA-256, structure). Rien n'est restauré.
 */
export function ImportBackupDialog({ open, onOpenChange, onImported }: { open: boolean; onOpenChange: (o: boolean) => void; onImported: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const handle = useRef<UploadHandle | null>(null);
  const keyRef = useRef<string | null>(null);
  const inputId = useId();
  const busy = phase.kind === 'uploading' || phase.kind === 'inspecting';

  const reset = () => {
    setFile(null);
    setPhase({ kind: 'idle' });
    keyRef.current = null;
  };

  const close = (o: boolean) => {
    if (busy) return;
    if (!o) reset();
    onOpenChange(o);
  };

  const start = async () => {
    if (!file || busy) return;
    keyRef.current ??= newIdempotencyKey();
    setPhase({ kind: 'uploading', progress: { loaded: 0, total: file.size } });
    const h = uploadArchive(file, {
      idempotencyKey: keyRef.current,
      onProgress: (p) => setPhase({ kind: 'uploading', progress: p }),
      onUploaded: () => setPhase({ kind: 'inspecting' }),
    });
    handle.current = h;
    try {
      const result = await h.promise;
      keyRef.current = null;
      setPhase({ kind: 'done', result });
      toast.success('Archive importée', { description: file.name });
      onImported();
    } catch (err) {
      if (isAbortError(err)) {
        keyRef.current = null;
        setPhase({ kind: 'idle' });
        toast.message('Envoi annulé');
      } else {
        setPhase({ kind: 'error', message: errorMessage(err) });
      }
    } finally {
      handle.current = null;
    }
  };

  const frac =
    phase.kind === 'uploading' && phase.progress.total ? Math.min(1, phase.progress.loaded / phase.progress.total) : null;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-xl" onInteractOutside={(e) => busy && e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Importer une archive</DialogTitle>
          <DialogDescription>
            Envoyer un fichier créé avec <span className="font-mono">mongodump --archive --gzip</span>. Il est contrôlé (SHA-256 et
            structure) puis ajouté aux sauvegardes. Rien n’est restauré.
          </DialogDescription>
        </DialogHeader>

        {phase.kind === 'done' ? (
          <div className="space-y-3" data-testid="import-result">
            <p className="flex items-center gap-2 text-sm text-success">
              <CheckCircle2 className="size-4" aria-hidden /> Importée{phase.result.backup ? ` comme sauvegarde de « ${phase.result.backup.db} »` : ''}.
            </p>
            {phase.result.inspection ? (
              <InspectionSummary inspection={phase.result.inspection} />
            ) : (
              <p className="text-sm text-muted-foreground">Cette archive avait déjà été importée par la même requête.</p>
            )}
            {phase.result.backup && (
              <p className="text-sm">
                <Link href={`/restore?backup=${encodeURIComponent(phase.result.backup.id)}`} className="text-primary underline-offset-4 hover:underline">
                  Restaurer cette archive
                </Link>
              </p>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <label
              htmlFor={inputId}
              className="flex cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center transition-colors hover:border-primary/40 has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/40"
            >
              <FileArchive className="size-6 text-muted-foreground" aria-hidden />
              {file ? (
                <span className="text-sm">
                  <span className="font-medium">{file.name}</span> <span className="text-muted-foreground">· {formatBytes(file.size)}</span>
                </span>
              ) : (
                <span className="text-sm text-muted-foreground">Choisir une archive .gz</span>
              )}
              <input
                id={inputId}
                type="file"
                accept=".gz,.archive,application/gzip"
                className="sr-only"
                disabled={busy}
                data-testid="import-file"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  keyRef.current = null;
                  setPhase({ kind: 'idle' });
                }}
              />
            </label>

            {phase.kind === 'uploading' && (
              <div className="space-y-1.5" role="status">
                <div className="flex justify-between text-xs text-muted-foreground">
                  <span>Envoi en cours…</span>
                  <span className="tabular-nums">
                    {formatBytes(phase.progress.loaded)}
                    {phase.progress.total !== null && ` / ${formatBytes(phase.progress.total)} · ${formatPercent(frac)}`}
                  </span>
                </div>
                <Progress value={frac === null ? null : frac * 100} aria-label="Progression de l’envoi" />
              </div>
            )}
            {phase.kind === 'inspecting' && (
              <div className="space-y-1.5" role="status">
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" aria-hidden /> Envoi terminé. Contrôle de l’archive (SHA-256 et structure)…
                </p>
                <Progress value={null} aria-label="Inspection de l’archive" />
              </div>
            )}
            {phase.kind === 'error' && (
              <p role="alert" className="text-sm text-destructive">
                {phase.message}
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          {phase.kind === 'done' ? (
            <>
              <Button variant="outline" onClick={reset}>
                Importer une autre archive
              </Button>
              <Button onClick={() => close(false)}>Terminé</Button>
            </>
          ) : phase.kind === 'uploading' ? (
            <Button variant="outline" onClick={() => handle.current?.abort()}>
              Annuler l’envoi
            </Button>
          ) : (
            <>
              <Button variant="outline" onClick={() => close(false)} disabled={busy}>
                Fermer
              </Button>
              <Button onClick={() => void start()} disabled={!file || busy} data-testid="start-import">
                {busy ? <Loader2 className="animate-spin" /> : <Upload />}
                {phase.kind === 'error' ? 'Réessayer' : 'Envoyer et contrôler'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
