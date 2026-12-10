import { z } from 'zod';
import { withGuard } from '@/server/http/guard';
import { ok } from '@/server/http/respond';
import { getRuntime } from '@/server/runtime';
import type { ToolsPayload } from '@/lib/system';
import { allInstallHints, currentPlatform, detectTools, MIN_TOOLS_VERSION } from './detection';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** `?refresh=1` (ou `true`) : ignore le cache court et relance la détection. */
const toolsQuerySchema = z.object({
  refresh: z.enum(['0', '1', 'true', 'false']).optional(),
});

/**
 * GET /api/system/tools : détection de mongodump / mongorestore, versions, instructions par OS.
 * Résultat mis en cache quelques secondes (cf. `server/process/toolsCache.ts`), invalidé quand
 * le réglage `toolsDir` change ou avec `?refresh=1`.
 */
export const GET = withGuard({ requireTokenOnGet: true, query: toolsQuerySchema }, async ({ query }) => {
  const { toolsDir } = getRuntime().settings();
  const platform = currentPlatform();
  const refresh = query.refresh === '1' || query.refresh === 'true';
  const detected = await detectTools(toolsDir, { refresh });
  const payload: ToolsPayload = {
    ...detected,
    platform,
    minVersion: MIN_TOOLS_VERSION,
    toolsDir,
    installHints: allInstallHints(platform),
    checkedAt: new Date().toISOString(),
  };
  return ok(payload);
});
