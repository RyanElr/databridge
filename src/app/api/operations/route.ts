import { withGuard } from '@/server/http/guard';
import { ok } from '@/server/http/respond';
import { listOperations, listQuerySchema } from './_lib/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Historique des opérations, filtrable (type, statut) et paginé (limit, offset). */
export const GET = withGuard({ query: listQuerySchema, requireTokenOnGet: true }, ({ query }) => ok(listOperations(query)));
