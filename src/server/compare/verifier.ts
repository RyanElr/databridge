import { compareLevelLabel, q } from '../text/fr';
import { withConnectionSession } from '../engines/registry';
import { OperationCancelledError } from '../operations/registry';
import { getRuntime } from '../runtime';
import type { CompareReport, CompareRequest, OperationContext } from '../types';
import { CompareAbortedError } from './deep';
import { runComparison } from './engine';

/**
 * Vérification de contenu (niveaux `hash` et `deep`) d'une migration, branchée sur le moteur
 * de comparaison (`runComparison` : métadonnées, `dbHash`, puis jointure-fusion en BSON brut
 * pour toute collection dont le hash diffère ou est indisponible). LECTURE SEULE des deux
 * côtés. Sessions ouvertes sur les connexions enregistrées (pool), toujours rendues.
 *
 * Utilisée par `resolveDeepVerifier()` (src/server/migration/verify.ts).
 */
export async function verifyContent(r: CompareRequest, ctx: OperationContext): Promise<CompareReport> {
  const readPreference = getRuntime().settings().readPreference;
  ctx.log('info', 'app', `Vérification du contenu (« ${compareLevelLabel(r.level)} ») démarrée : comparaison en lecture seule de la source ${q(r.a.db)} et de la destination ${q(r.b.db)}.`);
  try {
    return await withConnectionSession(r.a.connectionId, (sa) =>
      withConnectionSession(r.b.connectionId, (sb) =>
        runComparison(
          {
            a: { client: sa.client, db: r.a.db, ...(r.a.collections ? { collections: r.a.collections } : {}) },
            b: { client: sb.client, db: r.b.db, ...(r.b.collections ? { collections: r.b.collections } : {}) },
            level: r.level,
            fieldPaths: r.fieldPaths,
            sampleLimit: r.sampleLimit,
            readPreference,
            opId: ctx.opId,
            refs: { a: r.a, b: r.b },
          },
          {
            signal: ctx.signal,
            log: (level, message) => ctx.log(level, 'app', message),
          },
        ),
      ),
    );
  } catch (err) {
    if (err instanceof CompareAbortedError || ctx.signal.aborted) throw new OperationCancelledError('Vérification annulée.');
    throw err;
  }
}
