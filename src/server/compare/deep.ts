import type { FindCursor, MongoClient, ReadPreferenceMode } from 'mongodb';
import type { CompareSample } from '../types';
import { compareIds, rawIdOf, type RawId } from './bsonOrder';
import { diffFieldPaths, findIdElement, idToEJSON, toBuffer } from './normalize';

/**
 * Comparaison APPROFONDIE (cf. ARCHITECTURE G.3), en LECTURE SEULE :
 * jointure-fusion en flux de deux curseurs triés sur `_id`, documents lus en BSON BRUT.
 *
 * - Curseurs : `find({}, {raw:true}).sort({_id:1}).hint({_id:1}).collation({locale:'simple'})`,
 *   `batchSize` 1000 : la mémoire reste en O(lot), quelle que soit la taille de la collection.
 * - Avancement selon `bsonOrder.ts` (ordre du serveur, types mélangés compris). Par sécurité,
 *   chaque curseur est contrôlé : un `_id` non strictement croissant (ordre inattendu)
 *   interrompt la comparaison par une erreur plutôt que de produire un faux résultat.
 * - `_id` égaux : comparaison des octets (strict : types BSON ET ordre des champs) ;
 *   chemins de champs différents en option.
 * - Compteurs exhaustifs, échantillons limités à `sampleLimit` par collection.
 * - Annulable entre deux lots (`signal`).
 * - Seuls les `_id` (EJSON canonique) et des chemins de champs sortent d'ici : jamais une valeur.
 */

export const DEFAULT_BATCH_SIZE = 1000;
const PROGRESS_EVERY_DOCS = 1000;
const PROGRESS_EVERY_MS = 500;

export class CompareOrderError extends Error {
  constructor(collection: string, side: 'A' | 'B') {
    super(
      `Ordre des _id inattendu renvoyé par le côté ${side} pour la collection « ${collection} » : la comparaison document par document a été arrêtée pour éviter un résultat faux.`,
    );
    this.name = 'CompareOrderError';
  }
}

export class CompareAbortedError extends Error {
  constructor() {
    super('Comparaison annulée.');
    this.name = 'CompareAbortedError';
  }
}

/** Côté d'une comparaison approfondie : tout objet exposant un `MongoClient` (ex. `MongoSession`). */
export interface DeepSide {
  client: MongoClient;
  db: string;
}

export interface DeepCollectionProgress {
  collection: string;
  /** Documents lus côté A et côté B depuis le début de la collection. */
  readA: number;
  readB: number;
}

export interface DeepCollectionOptions {
  fieldPaths?: boolean;
  sampleLimit?: number;
  batchSize?: number;
  readPreference?: ReadPreferenceMode;
  signal?: AbortSignal;
  onProgress?: (p: DeepCollectionProgress) => void;
}

export interface DeepCollectionResult {
  collection: string;
  missingInA: number;
  missingInB: number;
  different: number;
  /** Documents examinés de chaque côté. */
  readA: number;
  readB: number;
  samples: CompareSample[];
  samplesTruncated: boolean;
  /** Vrai si aucun écart n'a été trouvé (contenu prouvé identique). */
  identical: boolean;
}

interface Head {
  doc: Buffer;
  id: RawId;
}

class SortedRawReader {
  private cursor: FindCursor<Buffer>;
  private last: RawId | null = null;
  count = 0;

  constructor(
    side: DeepSide,
    private readonly collection: string,
    private readonly label: 'A' | 'B',
    opts: { batchSize: number; readPreference?: ReadPreferenceMode },
  ) {
    this.cursor = side.client
      .db(side.db)
      .collection(collection)
      .find({}, {
        raw: true,
        sort: { _id: 1 },
        hint: { _id: 1 },
        collation: { locale: 'simple' },
        batchSize: opts.batchSize,
        ...(opts.readPreference ? { readPreference: opts.readPreference } : {}),
      }) as unknown as FindCursor<Buffer>;
  }

  async next(): Promise<Head | null> {
    const raw = (await this.cursor.next()) as Uint8Array | null;
    if (raw === null) return null;
    const doc = toBuffer(raw);
    const el = findIdElement(doc);
    if (!el) throw new CompareOrderError(this.collection, this.label);
    const id = rawIdOf(doc, el);
    if (this.last !== null && compareIds(this.last, id) >= 0) throw new CompareOrderError(this.collection, this.label);
    this.last = id;
    this.count += 1;
    return { doc, id };
  }

  close(): Promise<void> {
    return this.cursor.close().catch(() => {});
  }
}

function idEJSON(head: Head): string {
  const el = findIdElement(head.doc);
  return el ? idToEJSON(head.doc, el) : 'null';
}

/** Compare en flux une collection de A avec la collection de même nom (ou `targetName`) de B. */
export async function deepCompareCollection(
  a: DeepSide,
  b: DeepSide,
  collection: string,
  opts: DeepCollectionOptions = {},
  targetName: string = collection,
): Promise<DeepCollectionResult> {
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
  const sampleLimit = Math.max(0, opts.sampleLimit ?? 1000);
  const signal = opts.signal;
  if (signal?.aborted) throw new CompareAbortedError();

  const ra = new SortedRawReader(a, collection, 'A', { batchSize, readPreference: opts.readPreference });
  const rb = new SortedRawReader(b, targetName, 'B', { batchSize, readPreference: opts.readPreference });
  const result: DeepCollectionResult = {
    collection,
    missingInA: 0,
    missingInB: 0,
    different: 0,
    readA: 0,
    readB: 0,
    samples: [],
    samplesTruncated: false,
    identical: false,
  };
  const sample = (kind: CompareSample['kind'], head: Head, paths?: string[]) => {
    if (result.samples.length >= sampleLimit) {
      result.samplesTruncated = true;
      return;
    }
    result.samples.push({ _idEJSON: idEJSON(head), kind, ...(paths ? { fieldPaths: paths } : {}) });
  };

  let sinceCheck = 0;
  let lastReport = Date.now();
  const checkpoint = () => {
    sinceCheck = 0;
    if (signal?.aborted) throw new CompareAbortedError();
    const now = Date.now();
    if (opts.onProgress && now - lastReport >= PROGRESS_EVERY_MS) {
      lastReport = now;
      opts.onProgress({ collection, readA: ra.count, readB: rb.count });
    }
  };

  try {
    let ha = await ra.next();
    let hb = await rb.next();
    while (ha !== null || hb !== null) {
      if (++sinceCheck >= Math.min(batchSize, PROGRESS_EVERY_DOCS)) checkpoint();
      const c = ha === null ? 1 : hb === null ? -1 : compareIds(ha.id, hb.id);
      if (c < 0 && ha !== null) {
        result.missingInB += 1;
        sample('missingInB', ha);
        ha = await ra.next();
      } else if (c > 0 && hb !== null) {
        result.missingInA += 1;
        sample('missingInA', hb);
        hb = await rb.next();
      } else if (ha !== null && hb !== null) {
        if (!ha.doc.equals(hb.doc)) {
          result.different += 1;
          if (result.samples.length < sampleLimit) {
            sample('different', ha, opts.fieldPaths ? diffFieldPaths(ha.doc, hb.doc) : undefined);
          } else {
            result.samplesTruncated = true;
          }
        }
        ha = await ra.next();
        hb = await rb.next();
      }
    }
    if (signal?.aborted) throw new CompareAbortedError();
  } finally {
    result.readA = ra.count;
    result.readB = rb.count;
    await Promise.all([ra.close(), rb.close()]);
  }
  opts.onProgress?.({ collection, readA: result.readA, readB: result.readB });
  result.identical = result.missingInA === 0 && result.missingInB === 0 && result.different === 0;
  return result;
}

/* ------------------------------------------------------------------ */
/* Vérificateur approfondi réutilisable (« DeepVerifier »)             */
/* ------------------------------------------------------------------ */

export interface DeepVerifyProgress {
  /** Collection en cours. */
  collection: string;
  /** Index (à partir de 0) de la collection en cours et nombre total. */
  index: number;
  total: number;
  readA: number;
  readB: number;
}

export interface DeepVerifyOptions {
  fieldPaths?: boolean;
  sampleLimit?: number;
  batchSize?: number;
  readPreference?: ReadPreferenceMode;
}

export interface DeepVerifyResult {
  /** Vrai si TOUTES les collections sont prouvées identiques. */
  identical: boolean;
  collections: DeepCollectionResult[];
}

/**
 * Vérification approfondie source → destination, collection par collection (même nom des
 * deux côtés, ou paire `{source, target}`). Lecture seule, annulable entre deux lots.
 * Conçue pour être injectée dans le moteur de migration (« DeepVerifier »).
 *
 * @throws CompareAbortedError si `signal` est déclenché ; CompareOrderError si l'ordre du
 *         serveur est inattendu ; toute erreur du pilote telle quelle.
 */
export async function deepVerify(
  source: DeepSide,
  destination: DeepSide,
  collections: readonly (string | { source: string; target: string })[],
  signal: AbortSignal,
  onProgress?: (p: DeepVerifyProgress) => void,
  options: DeepVerifyOptions = {},
): Promise<DeepVerifyResult> {
  const out: DeepCollectionResult[] = [];
  const total = collections.length;
  for (let index = 0; index < total; index++) {
    if (signal.aborted) throw new CompareAbortedError();
    const entry = collections[index] as string | { source: string; target: string };
    const src = typeof entry === 'string' ? entry : entry.source;
    const dst = typeof entry === 'string' ? entry : entry.target;
    const r = await deepCompareCollection(
      source,
      destination,
      src,
      {
        ...options,
        signal,
        onProgress: onProgress ? (p) => onProgress({ collection: src, index, total, readA: p.readA, readB: p.readB }) : undefined,
      },
      dst,
    );
    out.push(r);
  }
  return { identical: out.every((r) => r.identical), collections: out };
}
