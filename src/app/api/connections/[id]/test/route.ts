import { getProfileOr404, runConnectionTest, testFailure, withConnectionSession } from '@/server/engines/registry';
import { getRuntime } from '@/server/runtime';
import { ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { connectionIdParamsSchema } from '@/server/validation/connection';
import { savedTestSchema } from '../../_lib/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Teste une connexion enregistrée : ping, version, identité et, si `db` est fourni, droits.
 * En cas de succès, l'identité constatée est mémorisée dans le profil.
 */
export const POST = withGuard({ params: connectionIdParamsSchema, body: savedTestSchema }, async ({ params, body }) => {
  getProfileOr404(params.id);
  try {
    const result = await withConnectionSession(params.id, (session, profile) =>
      runConnectionTest(session, profile, body?.db),
    );
    getRuntime().history().connections.recordTest(params.id, result.identity);
    return ok(result);
  } catch (err) {
    const failure = testFailure(err);
    if (failure) return ok(failure);
    throw err;
  }
});
