import { withGuard } from '@/server/http/guard';
import { ok } from '@/server/http/respond';
import { cancelOperation, operationParamsSchema } from '../../_lib/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Demande l'annulation : `cancelled` aussitôt si en file, sinon `cancelling` puis `cancelled`. */
export const POST = withGuard({ params: operationParamsSchema }, ({ params }) => ok({ operation: cancelOperation(params.id) }));
