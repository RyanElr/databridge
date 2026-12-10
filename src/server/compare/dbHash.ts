import type { MongoClient } from 'mongodb';

/**
 * Niveau HASH (cf. ARCHITECTURE G.2) : commande `dbHash {collections:[…]}` (lecture seule).
 * Égalité des empreintes ⇒ contenu identique (octets BSON des documents, dans l'ordre `_id`).
 * Différent ou indisponible ⇒ la collection passe en comparaison approfondie.
 *
 * `dbHash` peut être refusé (droits, Atlas partagé, mongos) : on renvoie alors `null`
 * pour chaque collection, sans jamais conclure.
 *
 * ATTENTION : `dbHash` prend un verrou partagé sur la BASE pendant tout son calcul (mesuré
 * sur MongoDB 8.3 : `Database: R` ; les insertions dans n'importe quelle collection de la
 * base attendent la fin du calcul). Ce niveau n'est donc lancé que sur choix explicite de
 * l'utilisateur (niveau `hash`, avec avertissement dans l'interface) et toujours borné par
 * `maxTimeMS` : au-delà, la collection passe en comparaison approfondie (sans verrou).
 */

export const DBHASH_MAX_TIME_MS = 60_000;

export type HashMap = Map<string, string | null>;

/** Empreintes par collection ; `null` si la commande échoue ou si la collection est absente du résultat. */
export async function collectionHashes(client: MongoClient, db: string, collections: readonly string[]): Promise<HashMap> {
  const out: HashMap = new Map(collections.map((c) => [c, null]));
  if (collections.length === 0) return out;
  try {
    const reply = (await client
      .db(db)
      .command({ dbHash: 1, collections: [...collections], maxTimeMS: DBHASH_MAX_TIME_MS })) as {
      collections?: Record<string, unknown>;
    };
    for (const name of collections) {
      const h = reply.collections?.[name];
      if (typeof h === 'string' && h.length > 0) out.set(name, h);
    }
  } catch {
    // Indisponible : laissé à null.
  }
  return out;
}

export type HashVerdict = 'equal' | 'different' | 'unavailable';

export function hashVerdict(a: string | null | undefined, b: string | null | undefined): HashVerdict {
  if (!a || !b) return 'unavailable';
  return a === b ? 'equal' : 'different';
}
