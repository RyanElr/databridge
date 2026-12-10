import type { Document, MongoClient } from 'mongodb';
import type { CompareCollectionResult, IndexDiff } from '../types';
import { normalizeCollectionInfo, normalizeIndex, type CollectionMeta, type IndexMeta } from './normalize';

/**
 * Comparaison RAPIDE (cf. ARCHITECTURE G.1), toujours exécutée, en LECTURE SEULE :
 * `listCollections`, `listIndexes`, `countDocuments({})`. Aucune commande d'écriture.
 *
 * Des métadonnées et des comptes égaux ne prouvent PAS que le contenu est identique :
 * ce niveau ne peut conclure qu'à « différent » (`false`) ou « non vérifié » (`null`).
 */

const COMMAND_MAX_TIME_MS = 120_000;

export interface CollectionSnapshot extends CollectionMeta {
  /** Index triés par nom (vides pour une vue). */
  indexes: IndexMeta[];
  /** `countDocuments({})` ; `null` pour une vue (non compté). */
  count: number | null;
}

/** Collections visibles d'une base (hors `system.*`), normalisées. */
export async function listCollectionMetas(client: MongoClient, db: string): Promise<CollectionMeta[]> {
  const infos = (await client.db(db).listCollections({}, { nameOnly: false }).toArray()) as {
    name: string;
    type?: string;
    options?: Document;
  }[];
  return infos
    .filter((c) => typeof c.name === 'string' && !c.name.startsWith('system.'))
    .map(normalizeCollectionInfo)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export async function listIndexMetas(client: MongoClient, db: string, coll: string): Promise<IndexMeta[]> {
  const raw = await client.db(db).collection(coll).listIndexes().toArray();
  return raw.map(normalizeIndex).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export async function exactCount(client: MongoClient, db: string, coll: string): Promise<number> {
  return client.db(db).collection(coll).countDocuments({}, { maxTimeMS: COMMAND_MAX_TIME_MS });
}

/** Index + compte d'une collection (rien pour une vue). */
export async function snapshotCollection(client: MongoClient, db: string, meta: CollectionMeta): Promise<CollectionSnapshot> {
  if (meta.type === 'view') return { ...meta, indexes: [], count: null };
  const [indexes, count] = await Promise.all([listIndexMetas(client, db, meta.name), exactCount(client, db, meta.name)]);
  return { ...meta, indexes, count };
}

export function diffIndexes(a: readonly IndexMeta[], b: readonly IndexMeta[]): IndexDiff {
  const mapB = new Map(b.map((i) => [i.name, i.specKey]));
  const mapA = new Map(a.map((i) => [i.name, i.specKey]));
  const onlyA = a.filter((i) => !mapB.has(i.name)).map((i) => i.name);
  const onlyB = b.filter((i) => !mapA.has(i.name)).map((i) => i.name);
  const different = a.filter((i) => mapB.has(i.name) && mapB.get(i.name) !== i.specKey).map((i) => i.name);
  return { onlyA, onlyB, different };
}

export const EMPTY_INDEX_DIFF: IndexDiff = Object.freeze({ onlyA: [], onlyB: [], different: [] }) as IndexDiff;

/** Résultat « rapide » d'une collection présente des deux côtés. */
export function quickCollectionResult(a: CollectionSnapshot, b: CollectionSnapshot): CompareCollectionResult {
  const result: CompareCollectionResult = {
    name: a.name,
    presence: 'both',
    type: a.type === b.type ? a.type : undefined,
    optionsEqual: a.optionsKey === b.optionsKey,
    validatorEqual: a.validatorKey === b.validatorKey,
    indexDiff: diffIndexes(a.indexes, b.indexes),
    samples: [],
  };
  if (a.count !== null) result.countA = a.count;
  if (b.count !== null) result.countB = b.count;
  if (result.type === undefined) delete result.type;
  return result;
}

/** Résultat d'une collection présente d'un seul côté. */
export function onlyOneSideResult(snap: CollectionSnapshot, side: 'A' | 'B'): CompareCollectionResult {
  const result: CompareCollectionResult = {
    name: snap.name,
    presence: side === 'A' ? 'onlyA' : 'onlyB',
    type: snap.type,
    indexDiff:
      side === 'A'
        ? { onlyA: snap.indexes.map((i) => i.name), onlyB: [], different: [] }
        : { onlyA: [], onlyB: snap.indexes.map((i) => i.name), different: [] },
    samples: [],
  };
  if (snap.count !== null) {
    if (side === 'A') result.countA = snap.count;
    else result.countB = snap.count;
  }
  return result;
}

/** Vrai si les métadonnées ou les comptes révèlent une différence. */
export function hasQuickDifference(r: CompareCollectionResult): boolean {
  if (r.presence !== 'both') return true;
  if (r.optionsEqual === false || r.validatorEqual === false) return true;
  if (r.indexDiff.onlyA.length + r.indexDiff.onlyB.length + r.indexDiff.different.length > 0) return true;
  if (r.countA !== undefined && r.countB !== undefined && r.countA !== r.countB) return true;
  return false;
}
