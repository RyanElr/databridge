import { withGuard } from '@/server/http/guard';
import { ok } from '@/server/http/respond';
import { operationDetail, operationParamsSchema } from '../_lib/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Détail d'une opération : collections, progression, rapport et sauvegarde liés. */
export const GET = withGuard({ params: operationParamsSchema, requireTokenOnGet: true }, ({ params }) =>
  ok(operationDetail(params.id)),
);
