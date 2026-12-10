import { BSON, type ChangeStream, type Document, type MongoClient, type Timestamp } from 'mongodb';
import { assertTestDbName } from './loopbackGuard';

/**
 * Preuves d'immuabilité de la source, INDÉPENDANTES du code applicatif (aucun import de src/) :
 * - instantané : options (sans uuid), index (sans v/ns), comptes exacts, dbHash ;
 * - flux de modifications ouvert par le test sur la base source ;
 * - lecture de l'oplog (`local.oplog.rs`) : toute écriture sur la base, quel qu'en soit
 *   l'auteur (pilote ou mongodump), y laisserait une entrée.
 * Lecture seule, via le client d'administration des helpers.
 */

export interface SourceSnapshot {
  collections: Record<string, { type: string; options: string; indexes: string; count: number | null }>;
  dbHash: Record<string, string>;
  md5: string | null;
}

function canon(v: unknown): string {
  const sort = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sort);
    if (x && typeof x === 'object') {
      return Object.fromEntries(
        Object.keys(x as Record<string, unknown>)
          .sort()
          .map((k) => [k, sort((x as Record<string, unknown>)[k])]),
      );
    }
    return x;
  };
  return JSON.stringify(sort(BSON.EJSON.serialize(v as Document, { relaxed: false })));
}

export async function takeSnapshot(admin: MongoClient, db: string): Promise<SourceSnapshot> {
  assertTestDbName(db);
  const handle = admin.db(db);
  const infos = await handle.listCollections({}, { nameOnly: false }).toArray();
  const collections: SourceSnapshot['collections'] = {};
  // `system.*` (ex. system.views) : non lisibles par root, couverts par le dbHash de la base.
  const visible = infos.filter((c) => !String(c.name).startsWith('system.'));
  for (const info of visible.sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
    const options = { ...((info as Document).options ?? {}) } as Document;
    delete options.uuid;
    const type = String((info as Document).type ?? 'collection');
    let indexes = '[]';
    let count: number | null = null;
    if (type !== 'view') {
      const list = (await handle.collection(info.name).listIndexes().toArray()).map((i) => {
        const { v: _v, ns: _ns, ...rest } = i;
        return { ...rest, key: Object.entries(i.key as Document) };
      });
      indexes = canon(list.sort((a, b) => String(a.name).localeCompare(String(b.name))));
      count = await handle.collection(info.name).countDocuments({});
    }
    collections[info.name] = { type, options: canon(options), indexes, count };
  }
  const hash = (await handle.command({ dbHash: 1 })) as { collections?: Record<string, string>; md5?: string };
  return { collections, dbHash: hash.collections ?? {}, md5: hash.md5 ?? null };
}

/** Flux de modifications du test sur une base : chaque événement est conservé. */
export interface TestWatch {
  events: Document[];
  close(): Promise<Document[]>;
}

export async function watchDatabase(admin: MongoClient, db: string): Promise<TestWatch> {
  assertTestDbName(db);
  const stream: ChangeStream = admin.db(db).watch([], { showExpandedEvents: true, maxAwaitTimeMS: 200 });
  const events: Document[] = [];
  const first = await stream.tryNext();
  if (first) events.push(first);
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      try {
        const e = await stream.tryNext();
        if (e) events.push(e);
      } catch {
        return;
      }
    }
  })();
  return {
    events,
    async close() {
      await new Promise((r) => setTimeout(r, 800));
      stop = true;
      await stream.close().catch(() => {});
      await loop;
      return events;
    },
  };
}

/** Horodatage de la dernière entrée de l'oplog. */
export async function oplogNow(admin: MongoClient): Promise<Timestamp> {
  const last = await admin.db('local').collection('oplog.rs').find({}).sort({ $natural: -1 }).limit(1).next();
  return last?.ts as Timestamp;
}

/** Entrées de l'oplog touchant la base `db` après `since` (écritures directes, commandes, transactions). */
export async function oplogEntriesFor(admin: MongoClient, db: string, since: Timestamp): Promise<Document[]> {
  assertTestDbName(db);
  const prefix = new RegExp(`^${db}\\.`);
  return admin
    .db('local')
    .collection('oplog.rs')
    .find({ ts: { $gt: since }, $or: [{ ns: prefix }, { 'o.applyOps.ns': prefix }] })
    .project({ op: 1, ns: 1, ts: 1 })
    .toArray();
}
