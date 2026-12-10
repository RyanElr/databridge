import { withGuard, type RouteContext } from '@/server/http/guard';
import { operationEventsResponse, operationParamsSchema, SSE_HEADERS } from '../../_lib/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const guarded = withGuard({ params: operationParamsSchema, requireTokenOnGet: true }, ({ req, params }) =>
  operationEventsResponse(req, params.id),
);

/** Flux SSE d'une opération (reprise par `Last-Event-ID`, snapshot initial, heartbeat). */
export async function GET(req: Request, ctx: RouteContext): Promise<Response> {
  const res = await guarded(req, ctx);
  // `withGuard` impose `no-store` ; le flux reprend `no-cache, no-store, no-transform` pour
  // interdire toute compression ou mise en tampon (le proxy ne l'écrase pas, cf. proxy.ts).
  if (res.headers.get('content-type')?.startsWith('text/event-stream')) {
    res.headers.set('Cache-Control', SSE_HEADERS['Cache-Control'] as string);
  }
  return res;
}
