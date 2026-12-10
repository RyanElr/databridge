'use client';

import { useId, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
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
import { errorMessage } from '@/lib/client/api';
import { useSubmit } from '@/lib/client/hooks';

/**
 * Confirmation d'une action sensible en retapant exactement un nom.
 * Le bouton reste désactivé tant que la saisie ne correspond pas, puis pendant l'envoi.
 * `onConfirm` reçoit une Idempotency-Key stable pour cette intention.
 */
export function TypedConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  expected,
  confirmLabel = 'Confirmer',
  destructive = true,
  onConfirm,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  /** Texte à retaper (comparaison exacte, sensible à la casse). */
  expected: string;
  confirmLabel?: string;
  destructive?: boolean;
  onConfirm: (idempotencyKey: string) => Promise<void>;
  children?: React.ReactNode;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { pending, run } = useSubmit();
  const inputId = useId();
  const matches = value === expected;

  const handleOpenChange = (next: boolean) => {
    if (pending) return;
    if (!next) {
      setValue('');
      setError(null);
    }
    onOpenChange(next);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matches || pending) return;
    setError(null);
    try {
      await run(onConfirm);
      setValue('');
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent onInteractOutside={(e) => pending && e.preventDefault()}>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          {children}
          <div className="grid gap-2">
            <Label htmlFor={inputId} className="block font-normal text-muted-foreground">
              Saisir <span className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">{expected}</span> pour confirmer
            </Label>
            <Input
              id={inputId}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              autoFocus
              disabled={pending}
              aria-invalid={value.length > 0 && !matches ? true : undefined}
              data-testid="typed-confirm-input"
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)} disabled={pending}>
              Annuler
            </Button>
            <Button type="submit" variant={destructive ? 'destructive' : 'default'} disabled={!matches || pending}>
              {pending && <Loader2 className="animate-spin" />}
              {confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
