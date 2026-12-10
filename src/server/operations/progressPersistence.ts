import type { OperationCollectionRecord, OperationsRepository } from '../history/repositories/operations';
import type { CollectionRecordMapper, ProgressState } from '../types';

/**
 * Persistance d'une progression MESURÉE dans l'historique : compteurs de l'opération
 * (`docs_done`, `bytes_done`) et, si une correspondance est fournie, état par collection
 * (`operation_collections`). Appelée périodiquement pendant l'exécution et une dernière fois
 * à l'arrêt (succès, échec ou annulation) : après un rechargement, l'interface relit l'état
 * réel au moment de l'arrêt. Ne lève jamais (l'historique ne doit pas faire échouer l'opération).
 */
export function persistProgressState(
  repo: OperationsRepository,
  opId: string,
  state: ProgressState,
  mapper: CollectionRecordMapper | null,
): void {
  try {
    repo.update(opId, { docsDone: state.docsDone, bytesDone: state.bytesDone });
  } catch {
    /* historique facultatif */
  }
  if (!mapper || state.collections.length === 0) return;
  try {
    const records: OperationCollectionRecord[] = [];
    for (const c of state.collections) {
      const m = mapper(c);
      if (!m) continue;
      records.push({
        sourceNs: m.sourceNs,
        targetNs: m.targetNs,
        docsTotal: c.docsTotal,
        docsDone: c.docsDone,
        bytes: m.bytes,
        status: c.status,
      });
    }
    if (records.length > 0) repo.upsertCollections(opId, records);
  } catch {
    /* historique facultatif */
  }
}
