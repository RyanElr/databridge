import { z } from 'zod';
import { listBackups, startBackup } from '@/server/backup/backupService';
import { accepted, ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { backupRequestSchema } from '@/server/validation/backup';
import { idSchema } from '@/server/validation/names';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const listQuerySchema = z
  .object({
    connectionId: idSchema.optional(),
    origin: z.enum(['backup', 'migration', 'import']).optional(),
    limit: z.coerce.number().int().min(1).max(1000).optional(),
  })
  .strict();

/** Historique des sauvegardes (sans chemin absolu : `fileName` seulement). */
export const GET = withGuard({ query: listQuerySchema, requireTokenOnGet: true }, async ({ query }) => ok(listBackups(query)));

/** Lance une sauvegarde (opération `backup`). Idempotency-Key obligatoire. */
export const POST = withGuard({ body: backupRequestSchema, requireIdempotencyKey: true }, async ({ body, idempotencyKey }) =>
  accepted(await startBackup(body, idempotencyKey as string)),
);
