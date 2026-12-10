import type { MongoClient } from 'mongodb';
import type { PrivilegeAction, PrivilegeCheck } from '../../types';

/**
 * Lecture des droits via `connectionStatus { showPrivileges: true }` (lecture seule).
 * Si les droits ne sont pas lisibles (certains comptes Atlas), le résultat est `warn`,
 * jamais `pass` par défaut.
 */

export const REQUIRED_ACTIONS: Record<'read' | 'write', PrivilegeAction[]> = {
  read: ['find', 'listCollections', 'listIndexes'],
  write: ['insert', 'createCollection', 'createIndex', 'bypassDocumentValidation'],
};

export interface PrivilegeResource {
  db?: string;
  collection?: string;
  cluster?: boolean;
  anyResource?: boolean;
}

export interface Privilege {
  resource: PrivilegeResource;
  actions: string[];
}

interface ConnectionStatusReply {
  authInfo?: {
    authenticatedUsers?: { user: string; db: string }[];
    authenticatedUserPrivileges?: Privilege[];
  };
}

/** Le droit couvre-t-il TOUTES les collections (non système) de `db` ? */
function coversWholeDb(r: PrivilegeResource, db: string): boolean {
  if (r.anyResource === true) return true;
  if (r.cluster === true) return false;
  return (r.db === db || r.db === '') && r.collection === '';
}

/** Le droit porte-t-il sur une partie seulement des collections de `db` ? */
function coversSomeCollections(r: PrivilegeResource, db: string): boolean {
  return (r.db === db || r.db === '') && typeof r.collection === 'string' && r.collection !== '';
}

/** Évalue une liste de privilèges (fonction pure, testable sans serveur). */
export function evaluatePrivileges(privileges: readonly Privilege[], db: string, need: 'read' | 'write'): PrivilegeCheck {
  const required = REQUIRED_ACTIONS[need];
  const missing: PrivilegeAction[] = [];
  const partial: PrivilegeAction[] = [];
  for (const action of required) {
    const grants = privileges.filter((p) => p.actions.includes(action) || p.actions.includes('anyAction'));
    if (grants.some((p) => coversWholeDb(p.resource, db))) continue;
    missing.push(action);
    if (grants.some((p) => coversSomeCollections(p.resource, db))) partial.push(action);
  }
  if (missing.length === 0) {
    return { db, need, status: 'pass', readable: true, required, missing, detail: `Droits suffisants sur « ${db} ».` };
  }
  if (partial.length === missing.length) {
    return {
      db,
      need,
      status: 'warn',
      readable: true,
      required,
      missing,
      detail: `Droits limités à certaines collections de « ${db} » pour : ${partial.join(', ')}.`,
    };
  }
  return {
    db,
    need,
    status: 'fail',
    readable: true,
    required,
    missing,
    detail: `Droits manquants sur « ${db} » : ${missing.join(', ')}.`,
  };
}

/** Vérifie les droits de l'utilisateur connecté sur `db` pour une lecture ou une écriture. */
export async function checkPrivileges(client: MongoClient, db: string, need: 'read' | 'write'): Promise<PrivilegeCheck> {
  const required = REQUIRED_ACTIONS[need];
  let reply: ConnectionStatusReply;
  try {
    reply = (await client.db('admin').command({ connectionStatus: 1, showPrivileges: true })) as ConnectionStatusReply;
  } catch {
    return unreadable(db, need, required);
  }
  const users = reply.authInfo?.authenticatedUsers ?? [];
  const privileges = reply.authInfo?.authenticatedUserPrivileges;

  if (users.length === 0) {
    // Aucun utilisateur authentifié : soit l'authentification est désactivée (tous les droits),
    // soit l'accès est refusé. Une lecture de la liste des collections permet de trancher.
    try {
      const cursor = client.db(db).listCollections({}, { nameOnly: true, batchSize: 1 });
      await cursor.next();
      await cursor.close();
      return {
        db,
        need,
        status: 'pass',
        readable: true,
        required,
        missing: [],
        detail: 'Authentification désactivée sur ce serveur : aucun contrôle d’accès.',
      };
    } catch {
      return {
        db,
        need,
        status: 'fail',
        readable: true,
        required,
        missing: [...required],
        detail: `Aucun utilisateur authentifié et accès refusé à « ${db} ».`,
      };
    }
  }
  if (!Array.isArray(privileges)) return unreadable(db, need, required);
  return evaluatePrivileges(privileges, db, need);
}

function unreadable(db: string, need: 'read' | 'write', required: PrivilegeAction[]): PrivilegeCheck {
  return {
    db,
    need,
    status: 'warn',
    readable: false,
    required,
    missing: [],
    detail: 'Les droits ne sont pas lisibles sur ce serveur (fréquent sur Atlas) : ils seront appliqués à l’exécution de l’opération.',
  };
}
