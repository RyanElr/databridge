import { issueDownloadTicket } from '@/server/backup/backupService';
import { created } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { backupIdParamsSchema } from '@/server/validation/backup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Ticket de téléchargement à usage unique, valable 60 s. */
export const POST = withGuard({ params: backupIdParamsSchema }, async ({ params }) =>
  created(await issueDownloadTicket(params.id)),
);
