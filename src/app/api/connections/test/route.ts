import { runConnectionTest, testFailure, withDraftSession } from '@/server/engines/registry';
import { draftToProfile } from '@/server/engines/mongodb/uri';
import { ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { registerSecret } from '@/server/security/redact';
import { draftTestSchema } from '../_lib/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Teste un brouillon NON enregistré (client jetable, fermé après le test).
 * Réponse 200 `{ success: true, … }` ou `{ success: false, error }` : un échec de connexion
 * est un résultat de test, pas une erreur de l'API.
 */
export const POST = withGuard({ body: draftTestSchema }, async ({ body }) => {
  if (body.password) registerSecret(body.password);
  let conversion: ReturnType<typeof draftToProfile>;
  try {
    conversion = draftToProfile(body);
  } catch (err) {
    const failure = testFailure(err);
    if (failure) return ok(failure);
    throw err;
  }
  const { fields, password } = conversion;
  if (password) registerSecret(password);
  const profile = { ...fields, id: 'draft' };
  try {
    const result = await withDraftSession(profile, password ? { password } : null, (s) => runConnectionTest(s, profile));
    return ok(result);
  } catch (err) {
    const failure = testFailure(err);
    if (failure) return ok(failure);
    throw err;
  }
});
