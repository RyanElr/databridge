import { accepted, ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { startMigration } from '@/server/migration/service';
import { migrationStartSchema } from '@/server/validation/migration';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Lance une migration : `{ dryRunId, planHash, confirmation }` (confirmation = nom exact de la
 * base de destination), en-tête `Idempotency-Key` obligatoire.
 * 202 `{ opId, created: true, operation }` ; 200 `{ opId, created: false, operation }` si la clé
 * a déjà servi pour la même demande.
 */
export const POST = withGuard({ body: migrationStartSchema, requireIdempotencyKey: true }, async ({ body, idempotencyKey }) => {
  const result = await startMigration(body, idempotencyKey as string);
  return result.created ? accepted(result) : ok(result);
});
