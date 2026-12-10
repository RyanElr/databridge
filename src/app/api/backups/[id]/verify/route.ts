import { verifyBackup } from '@/server/backup/backupService';
import { ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { backupIdParamsSchema } from '@/server/validation/backup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Recalcul du SHA-256 et inspection de l'archive ; statut ok / corrupted / missing. */
export const POST = withGuard({ params: backupIdParamsSchema }, async ({ params, req }) =>
  ok(await verifyBackup(params.id, req.signal)),
);
