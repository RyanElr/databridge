import { withGuard } from '@/server/http/guard';
import { ok } from '@/server/http/respond';
import { logsQuerySchema, operationLogs, operationParamsSchema } from '../../_lib/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Journal d'une opération, paginé par curseur (`afterId`), messages déjà masqués. */
export const GET = withGuard(
  { params: operationParamsSchema, query: logsQuerySchema, requireTokenOnGet: true },
  ({ params, query }) => ok(operationLogs(params.id, query)),
);
