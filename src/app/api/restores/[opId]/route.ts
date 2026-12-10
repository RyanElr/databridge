import { z } from 'zod';
import { getRestoreDetail } from '@/server/backup/restoreService';
import { ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { idSchema } from '@/server/validation/names';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const paramsSchema = z.object({ opId: idSchema });

/** Opération de restauration, contrôle à blanc associé et rapport de vérification. */
export const GET = withGuard({ params: paramsSchema, requireTokenOnGet: true }, async ({ params }) =>
  ok(getRestoreDetail(params.opId)),
);
