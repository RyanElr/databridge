import { importArchive } from '@/server/backup/importService';
import { withGuard, type RouteContext } from '@/server/http/guard';
import { SECURITY_HEADERS } from '@/server/http/localOrigin';
import { created, ok } from '@/server/http/respond';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const guarded = withGuard({ allowMultipart: true, requireIdempotencyKey: true }, async ({ req, idempotencyKey }) => {
  const result = await importArchive(req, idempotencyKey as string);
  return result.created ? created(result) : ok(result);
});

/**
 * Import d'une archive `mongodump --archive --gzip` par téléversement multipart en flux
 * (champ `file`). Idempotency-Key obligatoire. Rien n'est restauré.
 *
 * Cette route est exclue du proxy (limite de 10 Mo de Next sur les corps qui le traversent) :
 * `withGuard` y refait les contrôles Host / Origin / jeton, et les en-têtes de sécurité que le
 * proxy pose ailleurs sont ajoutés ici (réponse JSON : CSP fermée).
 */
export async function POST(req: Request, ctx?: RouteContext): Promise<Response> {
  const res = await guarded(req, ctx);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  res.headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  return res;
}
