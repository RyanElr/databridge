import { ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { connectionIdParamsSchema, connectionSecretSchema } from '@/server/validation/connection';
import { deleteSecret, putSecret } from '../../_lib/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Enregistre (ou remplace) le mot de passe : coffre du système ou mémoire de session. */
export const PUT = withGuard({ params: connectionIdParamsSchema, body: connectionSecretSchema }, async ({ params, body }) =>
  ok(await putSecret(params.id, body.password, body.secretStorage)),
);

/** Oublie le mot de passe (coffre et session). */
export const DELETE = withGuard({ params: connectionIdParamsSchema }, async ({ params }) => ok(await deleteSecret(params.id)));
