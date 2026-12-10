import { downloadBackup } from '@/server/backup/backupService';
import { withGuard } from '@/server/http/guard';
import { backupIdParamsSchema, downloadTicketQuerySchema } from '@/server/validation/backup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Flux du fichier. Authentifié par le ticket à usage unique (un lien de téléchargement ne peut
 * pas porter l'en-tête du jeton) ; Host, Origin et Sec-Fetch-Site restent contrôlés.
 */
export const GET = withGuard({ params: backupIdParamsSchema, query: downloadTicketQuerySchema }, async ({ params, query }) =>
  downloadBackup(params.id, query.ticket),
);
