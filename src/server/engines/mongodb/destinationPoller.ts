import type { MongoClient } from 'mongodb';
import type { ProgressTracker } from '../../operations/progress';

/**
 * Seconde source RÉELLE de progression pendant une restauration (migration ou restauration
 * d'archive) : toutes les 2 s, pour chaque collection de destination déjà créée,
 * `$collStats.storageStats` donne le nombre de documents (`count`) et la taille BSON non
 * compressée (`size`), soit la même grandeur que les `dataSize` du contrôle à blanc qui
 * forment le total. Si `$collStats` est refusé, seul `estimatedDocumentCount` est lu.
 * Aucune mesure : aucune valeur (pas d'interpolation). Lecture seule.
 *
 * Les espaces de noms sont ceux de la DESTINATION (après renommage), comme les lignes
 * écrites par mongorestore : les deux sources alimentent la même entrée du suivi.
 */

export const DEST_POLL_INTERVAL_MS = 2_000;
const MAX_TIME_MS = 5_000;

export interface PolledCollection {
  /** Nom de la collection dans la base de destination. */
  name: string;
  /** Plafond des documents (nombre connu dans l'archive), si connu. */
  docsCap?: number | null;
  /** Collections chronologiques : comptes du conteneur non significatifs, ignorées. */
  timeseries?: boolean;
}

export interface CollectionMeasure {
  count: number | null;
  size: number | null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/** Mesure d'une collection de destination ; `null` si rien n'a pu être lu. */
export async function measureDestinationCollection(client: MongoClient, db: string, name: string): Promise<CollectionMeasure | null> {
  try {
    const docs = await client
      .db(db)
      .collection(name)
      .aggregate([{ $collStats: { storageStats: {} } }], { maxTimeMS: MAX_TIME_MS })
      .toArray();
    let count: number | null = null;
    let size: number | null = null;
    // Grappe partitionnée : un document par partition, sommés.
    for (const d of docs) {
      const s = (d?.storageStats ?? {}) as Record<string, unknown>;
      const c = num(s.count);
      const z = num(s.size);
      if (c !== null) count = (count ?? 0) + c;
      if (z !== null) size = (size ?? 0) + z;
    }
    if (count !== null || size !== null) return { count, size };
  } catch {
    /* $collStats refusé : repli sur le compte estimé */
  }
  try {
    const count = await client.db(db).collection(name).estimatedDocumentCount({ maxTimeMS: MAX_TIME_MS });
    return { count, size: null };
  } catch {
    return null;
  }
}

export interface DestinationPollerOptions {
  client: MongoClient;
  db: string;
  collections: readonly PolledCollection[];
  tracker: ProgressTracker;
  /** Appelé après chaque tour de mesure (publication de la progression). */
  onSample: () => void;
  intervalMs?: number;
}

export interface DestinationPoller {
  /** Arrête le sondage et attend la fin du tour en cours. */
  stop(): Promise<void>;
}

export function startDestinationPoller(opts: DestinationPollerOptions): DestinationPoller {
  const { client, db, tracker } = opts;
  let stopped = false;
  let running: Promise<void> | null = null;

  const tick = async () => {
    let existing: Set<string>;
    try {
      existing = new Set((await client.db(db).listCollections({}, { nameOnly: true }).toArray()).map((c) => String(c.name)));
    } catch {
      return; // mesure indisponible : aucune valeur
    }
    const statuses = new Map(tracker.snapshot().collections.map((c) => [c.ns, c.status]));
    for (const c of opts.collections) {
      if (stopped) return;
      if (c.timeseries || !existing.has(c.name)) continue;
      const m = await measureDestinationCollection(client, db, c.name);
      if (m === null || stopped) continue;
      const ns = `${db}.${c.name}`;
      if (m.count !== null) {
        const docs = typeof c.docsCap === 'number' ? Math.min(m.count, c.docsCap) : m.count;
        tracker.updateCollection(ns, {
          docsDone: docs,
          ...(docs > 0 && statuses.get(ns) === 'pending' ? { status: 'running' as const } : {}),
        });
      }
      if (m.size !== null) tracker.setCollectionBytes(ns, m.size);
    }
    if (!stopped) opts.onSample();
  };

  const timer = setInterval(() => {
    if (running === null) running = tick().catch(() => {}).finally(() => (running = null));
  }, opts.intervalMs ?? DEST_POLL_INTERVAL_MS);
  timer.unref?.();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running?.catch(() => {});
    },
  };
}
