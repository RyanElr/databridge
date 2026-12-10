import { withConnectionSession } from '@/server/engines/registry';
import { ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { connectionIdParamsSchema } from '@/server/validation/connection';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Bases accessibles avec leur taille (lecture seule, bases système exclues). */
export const GET = withGuard({ params: connectionIdParamsSchema, requireTokenOnGet: true }, async ({ params }) =>
  ok(await withConnectionSession(params.id, (session) => session.listDatabases())),
);
