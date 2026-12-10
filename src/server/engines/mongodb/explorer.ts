import { BSON, type Document, type MongoClient } from 'mongodb';
import type { CollectionSummary, CollectionType, DatabaseSummary, IndexSummary } from '../../types';
import { RESERVED_DB_NAMES } from '../../validation/names';

/**
 * Exploration en LECTURE SEULE : `listDatabases`, `listCollections`, `listIndexes`,
 * `$collStats` (statistiques de stockage). Aucune commande d'écriture n'est émise ici.
 *
 * - Les bases système (`admin`, `local`, `config`) et les collections `system.*` sont
 *   masquées : elles ne peuvent être ni source ni destination.
 * - Les valeurs BSON (options, validateurs, index) sont converties en EJSON relâché pour
 *   être sérialisables en JSON sans perte de type.
 */

const STATS_CONCURRENCY = 8;
const COMMAND_MAX_TIME_MS = 20_000;

function toPlain(value: unknown): Record<string, unknown> {
  return BSON.EJSON.serialize(value as Document, { relaxed: true }) as Record<string, unknown>;
}

function numberOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'bigint') return Number(v);
  if (v && typeof v === 'object' && 'toNumber' in v && typeof (v as { toNumber: unknown }).toNumber === 'function') {
    return (v as { toNumber: () => number }).toNumber();
  }
  return null;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
  return out;
}

export function isReservedDb(name: string): boolean {
  return (RESERVED_DB_NAMES as readonly string[]).includes(name.toLowerCase());
}

/** Bases accessibles avec leur taille sur disque (bases système exclues). */
export async function listDatabases(client: MongoClient): Promise<DatabaseSummary[]> {
  const reply = (await client
    .db('admin')
    .command({ listDatabases: 1, nameOnly: false, authorizedDatabases: true })) as {
    databases?: { name: string; sizeOnDisk?: unknown; empty?: unknown }[];
  };
  return (reply.databases ?? [])
    .filter((d) => typeof d.name === 'string' && !isReservedDb(d.name))
    .map((d) => ({
      name: d.name,
      sizeOnDisk: numberOrNull(d.sizeOnDisk),
      empty: typeof d.empty === 'boolean' ? d.empty : null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Vrai si la base ne contient AUCUNE entrée `listCollections` (vues et collections système comprises). */
export async function isDatabaseEmpty(client: MongoClient, db: string): Promise<boolean> {
  const cursor = client.db(db).listCollections({}, { nameOnly: true, batchSize: 1 });
  try {
    return (await cursor.next()) === null;
  } finally {
    await cursor.close().catch(() => {});
  }
}

const INDEX_KNOWN = new Set([
  'v',
  'ns',
  'name',
  'key',
  'unique',
  'sparse',
  'hidden',
  'expireAfterSeconds',
  'partialFilterExpression',
  'collation',
]);

export function toIndexSummary(raw: Document): IndexSummary {
  const key: Record<string, number | string> = {};
  for (const [k, v] of Object.entries((raw.key ?? {}) as Record<string, unknown>)) {
    const n = numberOrNull(v);
    key[k] = n ?? String(v);
  }
  const options: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!INDEX_KNOWN.has(k)) options[k] = v;
  }
  const summary: IndexSummary = { name: String(raw.name), key, options: toPlain(options) };
  if (raw.unique === true) summary.unique = true;
  if (raw.sparse === true) summary.sparse = true;
  if (raw.hidden === true) summary.hidden = true;
  const ttl = numberOrNull(raw.expireAfterSeconds);
  if (ttl !== null) summary.expireAfterSeconds = ttl;
  if (raw.partialFilterExpression) summary.partialFilterExpression = toPlain(raw.partialFilterExpression);
  if (raw.collation) summary.collation = toPlain(raw.collation);
  return summary;
}

interface CollectionInfo {
  name: string;
  type?: string;
  options?: Document;
}

interface StorageStats {
  count: number | null;
  dataSize: number | null;
  storageSize: number | null;
  totalIndexSize: number | null;
}

const NO_STATS: StorageStats = { count: null, dataSize: null, storageSize: null, totalIndexSize: null };

async function storageStats(client: MongoClient, db: string, coll: string): Promise<StorageStats> {
  try {
    const [doc] = await client
      .db(db)
      .collection(coll)
      .aggregate([{ $collStats: { storageStats: {} } }], { maxTimeMS: COMMAND_MAX_TIME_MS })
      .toArray();
    const s = (doc?.storageStats ?? {}) as Record<string, unknown>;
    return {
      count: numberOrNull(s.count),
      dataSize: numberOrNull(s.size),
      storageSize: numberOrNull(s.storageSize),
      totalIndexSize: numberOrNull(s.totalIndexSize),
    };
  } catch {
    // $collStats refusé (droits, type de collection) : nombre estimé à partir des métadonnées.
    try {
      const count = await client.db(db).collection(coll).estimatedDocumentCount({ maxTimeMS: COMMAND_MAX_TIME_MS });
      return { ...NO_STATS, count };
    } catch {
      return NO_STATS;
    }
  }
}

async function indexes(client: MongoClient, db: string, coll: string): Promise<IndexSummary[]> {
  try {
    const list = await client.db(db).collection(coll).listIndexes().toArray();
    return list.map(toIndexSummary).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function collectionType(t: string | undefined): CollectionType {
  return t === 'view' || t === 'timeseries' ? t : 'collection';
}

/**
 * Collections d'une base : type, options (sans `uuid`), validateur, nombre de documents
 * (métadonnées de stockage), tailles et index. Les vues n'ont ni statistiques ni index.
 */
export async function listCollections(client: MongoClient, db: string): Promise<CollectionSummary[]> {
  const infos = (await client.db(db).listCollections({}, { nameOnly: false }).toArray()) as CollectionInfo[];
  const visible = infos.filter((c) => typeof c.name === 'string' && !c.name.startsWith('system.'));
  const result = await mapLimit(visible, STATS_CONCURRENCY, async (info): Promise<CollectionSummary> => {
    const type = collectionType(info.type);
    const rawOptions = { ...(info.options ?? {}) } as Document;
    delete rawOptions.uuid;
    const options = toPlain(rawOptions);
    const validator = rawOptions.validator ? toPlain(rawOptions.validator) : null;
    if (type === 'view') {
      return { name: info.name, type, options, validator, ...NO_STATS, indexes: [] };
    }
    const [stats, idx] = await Promise.all([storageStats(client, db, info.name), indexes(client, db, info.name)]);
    return { name: info.name, type, options, validator, ...stats, indexes: idx };
  });
  return result.sort((a, b) => a.name.localeCompare(b.name));
}
