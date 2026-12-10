import { BSON, type Document, type MongoClient } from 'mongodb';
import type { CollectionType } from '../../types';

/**
 * Empreinte d'une base MongoDB en LECTURE SEULE (cf. ARCHITECTURE F, étape 2, et G point 1) :
 * - `listCollections` normalisé : options sans `uuid`, clés triées, validateur à part ;
 * - `listIndexes` normalisé : `v` et `ns` ignorés, ordre des champs de la clé CONSERVÉ
 *   (il change la sémantique d'un index composé), autres options triées ;
 * - `countDocuments({})` exact par collection (jamais l'estimation des métadonnées) ;
 * - `dbHash` des collections UNIQUEMENT sur demande explicite (`dbHash: true`) : la commande
 *   prend un verrou partagé sur la base pendant tout son calcul (mesuré sur 8.3 : verrou
 *   `Database: R`, insertions de la même base bloquées pendant tout le calcul). Elle n'est
 *   donc jamais lancée par défaut, et toujours bornée par `maxTimeMS` ;
 * - `hello.lastWrite.opTime`, à titre indicatif seulement (le primaire écrit une opération
 *   vide toutes les 10 s : cette valeur change sans écriture applicative).
 *
 * Commandes émises : listCollections, listIndexes, aggregate ($count via countDocuments),
 * hello, et dbHash si demandé. Aucune commande d'écriture.
 */

export interface NormalizedIndex {
  name: string;
  /** JSON canonique de la définition (sans `v`, `ns`, `name`). */
  spec: string;
}

export interface CollectionFingerprint {
  name: string;
  type: CollectionType;
  /** JSON canonique des options (sans `uuid` ni `validator`). */
  options: string;
  /** JSON canonique du validateur, `null` s'il n'y en a pas. */
  validator: string | null;
  indexes: NormalizedIndex[];
  /** `countDocuments({})` exact ; `null` pour une vue. */
  count: number | null;
}

export interface DbHashResult {
  /** Vrai si `dbHash` a été demandé (sinon : non exécuté, rien n'est conclu sur le contenu). */
  requested: boolean;
  available: boolean;
  /** md5 par collection (collections renvoyées par le serveur). */
  collections: Record<string, string>;
  /** Raison de l'indisponibilité (anglais, sans secret). */
  reason: string | null;
}

export interface DatabaseFingerprint {
  db: string;
  capturedAt: string;
  /** Collections présentes parmi celles demandées, triées par nom. */
  collections: CollectionFingerprint[];
  /** Collections demandées mais absentes. */
  missing: string[];
  dbHash: DbHashResult;
  /** `t:i` de `hello.lastWrite.opTime`, indicatif. */
  lastWriteOpTime: string | null;
}

export interface FingerprintOptions {
  /** Collections à prendre en compte ; `'all'` : toutes (hors `system.*`). */
  collections?: readonly string[] | 'all';
  /** Calculer `dbHash` (défaut : FAUX — verrou sur la base, cf. en-tête). */
  dbHash?: boolean;
  /** Délai maximal de `dbHash` (ms, défaut `DBHASH_MAX_TIME_MS`). */
  dbHashMaxTimeMS?: number;
  /** Vérifié entre deux collections. */
  signal?: AbortSignal;
  /** Délai maximal par commande (ms). */
  maxTimeMS?: number;
}

/** Délai maximal par défaut d'un `dbHash` demandé (verrou sur la base pendant le calcul). */
export const DBHASH_MAX_TIME_MS = 60_000;

/* ------------------------------------------------------------------ */
/* Normalisation (fonctions pures)                                     */
/* ------------------------------------------------------------------ */

function relaxed(value: unknown): unknown {
  return BSON.EJSON.serialize(value as Document, { relaxed: true });
}

/** Tri récursif des clés d'objet (les tableaux gardent leur ordre). */
export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortKeysDeep((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/** JSON canonique : EJSON relâché puis clés triées. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(relaxed(value ?? {})));
}

/** Options de collection normalisées : sans `uuid` ni `validator`. */
export function normalizeCollectionOptions(options: Document | undefined): { options: string; validator: string | null } {
  const copy: Document = { ...(options ?? {}) };
  delete copy.uuid;
  const validator = copy.validator as Document | undefined;
  delete copy.validator;
  return {
    options: canonicalJson(copy),
    validator: validator && Object.keys(validator).length > 0 ? canonicalJson(validator) : null,
  };
}

/** Définition d'index normalisée : `v`, `ns` et `name` retirés, ordre de la clé conservé. */
export function normalizeIndex(raw: Document): NormalizedIndex {
  const rest: Document = { ...raw };
  delete rest.v;
  delete rest.ns;
  delete rest.name;
  const key = (rest.key ?? {}) as Document;
  delete rest.key;
  const keyPairs = Object.entries(relaxed(key) as Record<string, unknown>);
  const spec = JSON.stringify({ key: keyPairs, options: sortKeysDeep(relaxed(rest)) });
  return { name: String(raw.name), spec };
}

function collectionType(t: unknown): CollectionType {
  return t === 'view' || t === 'timeseries' ? t : 'collection';
}

/* ------------------------------------------------------------------ */
/* Capture                                                             */
/* ------------------------------------------------------------------ */

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('Empreinte annulée.');
    err.name = 'AbortError';
    throw err;
  }
}

function toNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'bigint') return Number(v);
  if (v && typeof v === 'object' && 'toNumber' in v && typeof (v as { toNumber: unknown }).toNumber === 'function') {
    return (v as { toNumber: () => number }).toNumber();
  }
  return null;
}

function opTimeString(hello: Document): string | null {
  const ts = (hello.lastWrite as Document | undefined)?.opTime?.ts as { t?: number; i?: number; high?: number; low?: number } | undefined;
  if (!ts) return null;
  const t = ts.t ?? ts.high;
  const i = ts.i ?? ts.low;
  return t === undefined || i === undefined ? null : `${t}:${i}`;
}

/** Capture l'empreinte de `db` (lecture seule). */
export async function fingerprintDatabase(
  client: MongoClient,
  db: string,
  opts: FingerprintOptions = {},
): Promise<DatabaseFingerprint> {
  const maxTimeMS = opts.maxTimeMS ?? 300_000;
  const handle = client.db(db);
  const infos = (await handle.listCollections({}, { nameOnly: false }).toArray()) as Document[];
  const visible = infos.filter((c) => typeof c.name === 'string' && !(c.name as string).startsWith('system.'));
  const wanted = opts.collections === undefined || opts.collections === 'all' ? null : new Set(opts.collections);
  const selected = wanted ? visible.filter((c) => wanted.has(c.name as string)) : visible;
  const presentNames = new Set(selected.map((c) => c.name as string));
  const missing = wanted ? [...wanted].filter((n) => !presentNames.has(n)).sort() : [];

  const collections: CollectionFingerprint[] = [];
  for (const info of selected.sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
    throwIfAborted(opts.signal);
    const name = info.name as string;
    const type = collectionType(info.type);
    const { options, validator } = normalizeCollectionOptions(info.options as Document | undefined);
    if (type === 'view') {
      collections.push({ name, type, options, validator, indexes: [], count: null });
      continue;
    }
    const coll = handle.collection(name);
    const rawIndexes = type === 'timeseries' ? await coll.listIndexes().toArray().catch(() => []) : await coll.listIndexes().toArray();
    const indexes = rawIndexes.map(normalizeIndex).sort((a, b) => a.name.localeCompare(b.name));
    const count = toNumber(await coll.countDocuments({}, { maxTimeMS }));
    collections.push({ name, type, options, validator, indexes, count });
  }

  let dbHash: DbHashResult = { requested: false, available: false, collections: {}, reason: 'Non demandé.' };
  if (opts.dbHash === true) {
    throwIfAborted(opts.signal);
    const names = collections.filter((c) => c.type === 'collection').map((c) => c.name);
    if (names.length === 0) {
      dbHash = { requested: true, available: true, collections: {}, reason: null };
    } else {
      try {
        const reply = (await handle.command({
          dbHash: 1,
          collections: names,
          maxTimeMS: opts.dbHashMaxTimeMS ?? DBHASH_MAX_TIME_MS,
        })) as Document;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries((reply.collections ?? {}) as Record<string, unknown>)) {
          if (typeof v === 'string') out[k] = v;
        }
        dbHash = { requested: true, available: true, collections: out, reason: null };
      } catch (err) {
        const code = (err as { codeName?: string }).codeName;
        dbHash = {
          requested: true,
          available: false,
          collections: {},
          reason:
            code === 'Unauthorized'
              ? 'dbHash n’est pas autorisé pour ce compte.'
              : code === 'MaxTimeMSExpired'
                ? 'dbHash a dépassé son délai et a été arrêté.'
                : 'dbHash n’est pas disponible sur ce serveur.',
        };
      }
    }
  }

  let lastWriteOpTime: string | null = null;
  try {
    lastWriteOpTime = opTimeString((await client.db('admin').command({ hello: 1 })) as Document);
  } catch {
    lastWriteOpTime = null;
  }

  return { db, capturedAt: new Date().toISOString(), collections, missing, dbHash, lastWriteOpTime };
}

/* ------------------------------------------------------------------ */
/* Comparaison S0 / S1 (même base, deux instants)                      */
/* ------------------------------------------------------------------ */

export interface FingerprintDiff {
  equal: boolean;
  /** Différences lisibles (anglais), jamais de valeur de document. */
  differences: string[];
  /** Vrai si le contenu a pu être comparé par dbHash pour toutes les collections. */
  contentCompared: boolean;
  /** Vrai si dbHash avait été demandé pour les deux empreintes (sinon : volontairement non exécuté). */
  contentHashRequested: boolean;
}

/** Compare deux empreintes de la MÊME base (S0 et S1). */
export function compareFingerprints(a: DatabaseFingerprint, b: DatabaseFingerprint): FingerprintDiff {
  const differences: string[] = [];
  const mapA = new Map(a.collections.map((c) => [c.name, c]));
  const mapB = new Map(b.collections.map((c) => [c.name, c]));
  for (const name of [...new Set([...mapA.keys(), ...mapB.keys()])].sort()) {
    const ca = mapA.get(name);
    const cb = mapB.get(name);
    if (!ca) {
      differences.push(`Collection « ${name} » apparue.`);
      continue;
    }
    if (!cb) {
      differences.push(`Collection « ${name} » disparue.`);
      continue;
    }
    if (ca.type !== cb.type) differences.push(`Collection « ${name} » : type modifié.`);
    if (ca.options !== cb.options) differences.push(`Collection « ${name} » : options modifiées.`);
    if (ca.validator !== cb.validator) differences.push(`Collection « ${name} » : validateur modifié.`);
    if (JSON.stringify(ca.indexes) !== JSON.stringify(cb.indexes)) differences.push(`Collection « ${name} » : index modifiés.`);
    if (ca.count !== cb.count) differences.push(`Collection « ${name} » : nombre de documents modifié (${ca.count} → ${cb.count}).`);
  }
  let contentCompared = a.dbHash.available && b.dbHash.available;
  if (contentCompared) {
    for (const c of a.collections) {
      if (c.type !== 'collection') continue;
      const ha = a.dbHash.collections[c.name];
      const hb = b.dbHash.collections[c.name];
      if (ha === undefined || hb === undefined) {
        contentCompared = false;
        continue;
      }
      if (ha !== hb) differences.push(`Collection « ${c.name} » : empreinte du contenu modifiée.`);
    }
  }
  const contentHashRequested = a.dbHash.requested && b.dbHash.requested;
  return { equal: differences.length === 0, differences, contentCompared, contentHashRequested };
}
