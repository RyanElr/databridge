import { created, ok } from '@/server/http/respond';
import { withGuard } from '@/server/http/guard';
import { connectionDraftSchema } from '@/server/validation/connection';
import { createConnection, listConnections } from './_lib/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Liste des profils (sans secret, avec `hasSecret`). */
export const GET = withGuard({ requireTokenOnGet: true }, async () => ok(await listConnections()));

/** Création d'un profil. Le mot de passe éventuel est rangé selon `secretStorage`, jamais renvoyé. */
export const POST = withGuard({ body: connectionDraftSchema }, async ({ body }) => created(await createConnection(body)));
