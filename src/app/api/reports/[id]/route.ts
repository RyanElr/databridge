import { withGuard } from '@/server/http/guard';
import { notFound } from '@/server/http/apiErrors';
import { ok } from '@/server/http/respond';
import { toReportView } from '@/server/reports/export';
import { getRuntime } from '@/server/runtime';
import { z } from 'zod';
import { idSchema } from '@/server/validation/names';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const paramsSchema = z.object({ id: idSchema });

/** Rapport enregistré (contrôle à blanc, vérification ou comparaison). */
export const GET = withGuard({ params: paramsSchema, requireTokenOnGet: true }, ({ params }) => {
  const meta = getRuntime().history().reports.get(params.id);
  if (!meta) throw notFound('Rapport introuvable.');
  return ok(toReportView(meta));
});
