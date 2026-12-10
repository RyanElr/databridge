'use client';

import { toast } from 'sonner';
import { TypedConfirmDialog } from '@/components/common/TypedConfirmDialog';
import { connectionsApi } from '@/lib/client/connections';
import type { ConnectionProfileDTO } from '@/server/types';

/** Suppression d'un profil (jamais de la base) avec confirmation par saisie du nom. */
export function DeleteConnectionDialog({
  connection,
  open,
  onOpenChange,
  onDeleted,
}: {
  connection: Pick<ConnectionProfileDTO, 'id' | 'name'>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}) {
  return (
    <TypedConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Supprimer la connexion"
      description={
        <>
          Le profil enregistré <span className="font-medium text-foreground">{connection.name}</span> et son mot de passe conservé
          seront supprimés. Aucune base du serveur n’est modifiée.
        </>
      }
      expected={connection.name}
      confirmLabel="Supprimer la connexion"
      onConfirm={async (idempotencyKey) => {
        await connectionsApi.remove(connection.id, { idempotencyKey });
        toast.success('Connexion supprimée', { description: connection.name });
        onDeleted();
      }}
    />
  );
}
