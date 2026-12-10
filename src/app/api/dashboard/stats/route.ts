import { z } from 'zod';
import { withGuard } from '@/server/http/guard';
import { ok } from '@/server/http/respond';
import { computeDashboardStats } from '../_lib/stats';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const querySchema = z
  .object({
    /** `databases` : contacter chaque connexion enregistrée pour compter les bases accessibles. */
    probe: z.enum(['databases']).optional(),
  })
  .strict();

/**
 * Statistiques RÉELLES du tableau de bord, tirées de SQLite. Le nombre de bases accessibles
 * n'est calculé que sur demande explicite (`?probe=databases`) ; sinon il vaut `null`.
 */
export const GET = withGuard({ query: querySchema, requireTokenOnGet: true }, async ({ query }) =>
  ok(await computeDashboardStats({ probeDatabases: query.probe === 'databases' })),
);
