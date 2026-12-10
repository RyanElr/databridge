import { restoreDryRun } from '@/server/backup/restoreService';
import { ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { restoreRequestSchema } from '@/server/validation/restore';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Contrôle à blanc d'une restauration vers une nouvelle base ; rapport enregistré. */
export const POST = withGuard({ body: restoreRequestSchema }, async ({ body }) => ok(await restoreDryRun(body)));
