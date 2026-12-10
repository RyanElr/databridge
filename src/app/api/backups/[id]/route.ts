import { deleteBackup, getBackupDetail } from '@/server/backup/backupService';
import { ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { backupDeleteSchema, backupIdParamsSchema } from '@/server/validation/backup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Détail d'une sauvegarde et dernière inspection connue. */
export const GET = withGuard({ params: backupIdParamsSchema, requireTokenOnGet: true }, async ({ params }) =>
  ok(getBackupDetail(params.id)),
);

/** Supprime le fichier de sauvegarde et son enregistrement (confirmation saisie). Ne touche jamais à MongoDB. */
export const DELETE = withGuard({ params: backupIdParamsSchema, body: backupDeleteSchema }, async ({ params, body }) =>
  ok(await deleteBackup(params.id, body.confirmation)),
);
