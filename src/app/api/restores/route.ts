import { z } from 'zod';
import { startRestore } from '@/server/backup/restoreService';
import { accepted, ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { getRuntime } from '@/server/runtime';
import { restoreStartSchema } from '@/server/validation/restore';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const listQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() }).strict();

/** Restaurations récentes (opérations `restore`). */
export const GET = withGuard({ query: listQuerySchema, requireTokenOnGet: true }, async ({ query }) =>
  ok(
    getRuntime()
      .history()
      .operations.list({ type: 'restore', limit: query.limit ?? 100 })
      .map(({ params: _p, ...op }) => op),
  ),
);

/** Lance la restauration : `{ dryRunId, planHash, confirmation: "<base de destination>" }`. */
export const POST = withGuard({ body: restoreStartSchema, requireIdempotencyKey: true }, async ({ body, idempotencyKey }) =>
  accepted(await startRestore(body, idempotencyKey as string)),
);
