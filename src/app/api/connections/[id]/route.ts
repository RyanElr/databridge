import { getProfileOr404 } from '@/server/engines/registry';
import { ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { connectionIdParamsSchema, connectionPatchSchema } from '@/server/validation/connection';
import { deleteConnection, patchConnection, toDTO } from '../_lib/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withGuard({ params: connectionIdParamsSchema, requireTokenOnGet: true }, async ({ params }) =>
  ok(await toDTO(getProfileOr404(params.id))),
);

/** Renommer, changer le stockage du mot de passe, ou modifier l’adresse (URI ou champs séparés). */
export const PATCH = withGuard({ params: connectionIdParamsSchema, body: connectionPatchSchema }, async ({ params, body }) =>
  ok(await patchConnection(params.id, body)),
);

/** Supprime le profil et son mot de passe enregistré. Ne touche JAMAIS à la base MongoDB. */
export const DELETE = withGuard({ params: connectionIdParamsSchema }, async ({ params }) =>
  ok(await deleteConnection(params.id)),
);
