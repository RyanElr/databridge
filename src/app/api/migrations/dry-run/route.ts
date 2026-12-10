import { ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { createDryRun } from '@/server/migration/service';
import { migrationPlanSchema } from '@/server/validation/migration';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Contrôle à blanc d'une migration (lecture seule) : renvoie le `DryRunReport` enregistré,
 * accompagné du plan normalisé (`plan`). `Idempotency-Key` facultative (aucune opération lancée).
 */
export const POST = withGuard({ body: migrationPlanSchema }, async ({ body }) => ok(await createDryRun(body)));
