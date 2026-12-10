import { describe } from 'vitest';
import { locateTools, type ToolInfo, type ToolsStatus } from '@/server/process/toolLocator';

/**
 * Détection des vrais mongodump / mongorestore pour la suite tests/tools/
 * (`DATABRIDGE_TOOLS_DIR` ou PATH, comme l'application).
 * - Outils absents : la suite est marquée « SKIPPED (outils absents) », de façon visible.
 * - `DATABRIDGE_REQUIRE_TOOLS=1` : l'absence des outils fait ÉCHOUER la suite.
 */

export const toolsStatus: ToolsStatus = await locateTools({ env: process.env });

export const SKIP_LABEL = 'SKIPPED (outils absents)';

export function requireTools(): { mongodump: ToolInfo; mongorestore: ToolInfo } {
  if (!toolsStatus.mongodump || !toolsStatus.mongorestore) {
    throw new Error(`${SKIP_LABEL} : ${toolsStatus.problems.map((p) => p.message).join(' ')}`);
  }
  return { mongodump: toolsStatus.mongodump, mongorestore: toolsStatus.mongorestore };
}

/** `describe` qui s'exécute si les outils sont là, sinon « SKIPPED (outils absents) ». */
export function describeWithTools(name: string, fn: () => void): void {
  if (toolsStatus.ok) {
    describe(name, fn);
    return;
  }
  const reason = toolsStatus.problems.map((p) => p.message).join(' ');
  if (process.env.DATABRIDGE_REQUIRE_TOOLS === '1') {
    describe(name, () => {
      throw new Error(`Outils MongoDB requis (DATABRIDGE_REQUIRE_TOOLS=1) : ${reason}`);
    });
    return;
  }
  // Écriture directe : Vitest n'affiche pas les console.* d'un fichier entièrement ignoré.
  process.stderr.write(`\n[tests/tools] ${SKIP_LABEL} : ${reason} Définir DATABRIDGE_TOOLS_DIR pour les lancer.\n`);
  describe.skip(`${name} — ${SKIP_LABEL}`, fn);
}
