import { z } from 'zod';
import { notFound } from '@/server/http/apiErrors';
import { withGuard } from '@/server/http/guard';
import { contentDisposition, exportReport, toReportView } from '@/server/reports/export';
import { getRuntime } from '@/server/runtime';
import { idSchema } from '@/server/validation/names';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const paramsSchema = z.object({ id: idSchema });
const querySchema = z.object({ format: z.enum(['json', 'md', 'csv']).default('json') }).strict();

/** Export d'un rapport en fichier (JSON, Markdown ou CSV), sans valeur de document ni secret. */
export const GET = withGuard(
  { params: paramsSchema, query: querySchema, requireTokenOnGet: true },
  ({ params, query }) => {
    const meta = getRuntime().history().reports.get(params.id);
    if (!meta) throw notFound('Rapport introuvable.');
    const file = exportReport(toReportView(meta), query.format);
    return new Response(file.body, {
      status: 200,
      headers: {
        'Content-Type': file.contentType,
        'Content-Disposition': contentDisposition(file.fileName),
        'X-Content-Type-Options': 'nosniff',
      },
    });
  },
);
