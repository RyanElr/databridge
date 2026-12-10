'use client';

import { useState } from 'react';
import { Loader2, OctagonX } from 'lucide-react';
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
import { errorMessage } from '@/lib/client/api';
import { useSubmit } from '@/lib/client/hooks';
import { TYPE_LABELS } from '@/lib/client/operationModel';
import { operationsApi } from '@/lib/client/operations';
import type { OperationStatus, OperationType } from '@/server/types';

const CONSEQUENCES: Partial<Record<OperationType, string>> = {
  migration:
    'La base source n’est jamais modifiée. Si la restauration dans la destination a déjà commencé, la destination reste partielle et n’est PAS supprimée : il faudra la vérifier et la supprimer manuellement.',
  restore:
    'Si la restauration a déjà commencé, la destination reste partielle et n’est PAS supprimée : il faudra la vérifier et la supprimer manuellement.',
  backup: 'L’archive incomplète est abandonnée. La base n’est pas modifiée.',
  compare: 'Rien n’est écrit dans les deux bases. Aucun rapport n’est produit.',
  import: 'Le fichier envoyé est abandonné.',
};

/** Désignation de l'opération : « cette migration », « la migration »… (import est masculin). */
const THIS_OP: Record<OperationType, string> = {
  migration: 'cette migration',
  backup: 'cette sauvegarde',
  restore: 'cette restauration',
  compare: 'cette comparaison',
  import: 'cet import',
};
const THE_OP: Record<OperationType, string> = {
  migration: 'la migration',
  backup: 'la sauvegarde',
  restore: 'la restauration',
  compare: 'la comparaison',
  import: 'l’import',
};

/** Annulation avec confirmation explicite ; « Annulation en cours… » tant que le serveur n'a pas fini. */
export function CancelOperationButton({
  opId,
  type,
  status,
  onCancelled,
}: {
  opId: string;
  type: OperationType;
  status: OperationStatus | null;
  onCancelled?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { pending, run } = useSubmit();

  if (status === 'cancelling') {
    return (
      <Button variant="outline" size="sm" disabled>
        <Loader2 className="animate-spin" /> Annulation en cours…
      </Button>
    );
  }
  if (status !== 'running' && status !== 'queued') return null;

  const confirm = async () => {
    setError(null);
    try {
      await run((key) => operationsApi.cancel(opId, { idempotencyKey: key }));
      toast.message('Annulation demandée', { description: `${TYPE_LABELS[type]} ${opId.slice(0, 8)}` });
      setOpen(false);
      onCancelled?.();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)} data-testid="cancel-operation">
        <OctagonX /> Annuler l’opération
      </Button>
      <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Annuler {THIS_OP[type]}&nbsp;?</DialogTitle>
            <DialogDescription>{CONSEQUENCES[type]}</DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Continuer l’opération
            </Button>
            <Button variant="destructive" onClick={() => void confirm()} disabled={pending} data-testid="confirm-cancel">
              {pending && <Loader2 className="animate-spin" />}
              Annuler {THE_OP[type]}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
