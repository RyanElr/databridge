import { BSON, type MongoClient, type Timestamp } from 'mongodb';
import { assertTestDbName } from './loopbackGuard';

/**
 * Empreinte d'une base de test (lecture seule) pour prouver qu'une sauvegarde ne la modifie pas :
 * listCollections complet (uuid compris : une collection recréée serait détectée), index,
 * comptes exacts et `dbHash` du serveur.
 */
export async function dbFingerprint(client: MongoClient, db: string): Promise<string> {
  assertTestDbName(db);
  const d = client.db(db);
  const infos = (await d.listCollections({}, { nameOnly: false }).toArray()).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const out: Record<string, unknown> = { collections: infos };
  for (const info of infos) {
    // Vues : pas de données ; system.* : décrites par listCollections, non agrégeables.
    if (info.type === 'view' || String(info.name).startsWith('system.')) continue;
    const c = d.collection(String(info.name));
    out[`idx:${String(info.name)}`] = (await c.listIndexes().toArray()).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    out[`count:${String(info.name)}`] = await c.countDocuments({});
  }
  const hash = await d.command({ dbHash: 1 });
  out.dbHash = { md5: hash.md5, collections: hash.collections };
  return BSON.EJSON.stringify(out, { relaxed: false });
}

/** Horodatage du cluster (à prendre avant l'opération observée). */
export async function clusterTime(client: MongoClient): Promise<Timestamp> {
  const r = await client.db('admin').command({ ping: 1 });
  return r.operationTime as Timestamp;
}

/** Entrées d'oplog écrites dans `db` depuis `since` (toute écriture, y compris commandes DDL). */
export async function oplogWritesSince(client: MongoClient, db: string, since: Timestamp): Promise<number> {
  assertTestDbName(db);
  return client
    .db('local')
    .collection('oplog.rs')
    .countDocuments({ ts: { $gt: since }, ns: { $regex: `^${db}\\.` } });
}
