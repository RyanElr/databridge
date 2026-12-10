import { submitCompare } from '@/server/compare/service';
import { withGuard } from '@/server/http/guard';
import { ok } from '@/server/http/respond';
import { compareRequestSchema } from '@/server/validation/compare';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Lance une comparaison (lecture seule des deux côtés) comme opération du registre.
 * `Idempotency-Key` obligatoire : une même clé renvoie la même opération (200 au lieu de 202).
 */
export const POST = withGuard(
  { body: compareRequestSchema, requireIdempotencyKey: true },
  async ({ body, idempotencyKey }) => {
    const result = await submitCompare(body, idempotencyKey as string);
    return ok(
      { opId: result.opId, created: result.created, operation: result.operation },
      { status: result.created ? 202 : 200 },
    );
  },
);
