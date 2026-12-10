import { withConnectionSession } from '@/server/engines/registry';
import { ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { databaseParamsSchema } from '../../../../_lib/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Collections : type, nombre de documents, tailles, index, options, validateurs (lecture seule). */
export const GET = withGuard({ params: databaseParamsSchema, requireTokenOnGet: true }, async ({ params }) =>
  ok(await withConnectionSession(params.id, (session) => session.listCollections(params.db))),
);
