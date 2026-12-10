import { BSON, type Document } from 'mongodb';

/**
 * Outils de normalisation de la comparaison (cf. ARCHITECTURE G).
 *
 * 1. Lecture de documents BSON BRUTS (Buffer renvoyé par `find({}, {raw:true})`) sans les
 *    désérialiser : parcours des éléments, extraction du seul `_id`, comparaison des octets,
 *    relevé des chemins de champs différents. Aucune valeur de document n'est jamais
 *    convertie en texte ni conservée : seuls les `_id` (en EJSON) et des chemins sortent d'ici.
 * 2. Normalisation des métadonnées (options de collection, validateurs, index) pour une
 *    comparaison stable : clés de premier niveau triées, `uuid`, `v`, `ns` ignorés,
 *    nombres comparés par valeur (EJSON relâché), car `mongorestore` peut recréer une
 *    option numérique avec un autre type BSON sans en changer le sens.
 */

/* ------------------------------------------------------------------ */
/* Lecture BSON brute                                                  */
/* ------------------------------------------------------------------ */

export const BSON_TYPE = {
  DOUBLE: 0x01,
  STRING: 0x02,
  OBJECT: 0x03,
  ARRAY: 0x04,
  BINARY: 0x05,
  UNDEFINED: 0x06,
  OBJECT_ID: 0x07,
  BOOLEAN: 0x08,
  DATE: 0x09,
  NULL: 0x0a,
  REGEX: 0x0b,
  DB_POINTER: 0x0c,
  CODE: 0x0d,
  SYMBOL: 0x0e,
  CODE_W_SCOPE: 0x0f,
  INT32: 0x10,
  TIMESTAMP: 0x11,
  INT64: 0x12,
  DECIMAL128: 0x13,
  MIN_KEY: 0xff,
  MAX_KEY: 0x7f,
} as const;

export class MalformedBsonError extends Error {
  constructor(message = 'Document BSON mal formé.') {
    super(message);
    this.name = 'MalformedBsonError';
  }
}

/** Élément d'un document BSON : type, nom, et bornes de la valeur dans le tampon. */
export interface RawElement {
  type: number;
  /** Nom du champ (octets UTF-8, sans le NUL final). */
  nameStart: number;
  nameEnd: number;
  /** Début et fin (exclue) de la valeur. */
  valueStart: number;
  valueEnd: number;
}

export function toBuffer(data: Uint8Array): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function cstringEnd(buf: Buffer, pos: number, limit: number): number {
  const end = buf.indexOf(0, pos);
  if (end === -1 || end >= limit) throw new MalformedBsonError();
  return end;
}

function int32At(buf: Buffer, pos: number, limit: number): number {
  if (pos + 4 > limit) throw new MalformedBsonError();
  return buf.readInt32LE(pos);
}

/** Taille de la valeur d'un élément de type `type` commençant en `pos`. */
function valueSize(buf: Buffer, type: number, pos: number, limit: number): number {
  switch (type) {
    case BSON_TYPE.DOUBLE:
    case BSON_TYPE.DATE:
    case BSON_TYPE.TIMESTAMP:
    case BSON_TYPE.INT64:
      return 8;
    case BSON_TYPE.STRING:
    case BSON_TYPE.CODE:
    case BSON_TYPE.SYMBOL: {
      const n = int32At(buf, pos, limit);
      if (n < 1) throw new MalformedBsonError();
      return 4 + n;
    }
    case BSON_TYPE.OBJECT:
    case BSON_TYPE.ARRAY:
    case BSON_TYPE.CODE_W_SCOPE: {
      const n = int32At(buf, pos, limit);
      if (n < 5) throw new MalformedBsonError();
      return n;
    }
    case BSON_TYPE.BINARY: {
      const n = int32At(buf, pos, limit);
      if (n < 0) throw new MalformedBsonError();
      return 5 + n;
    }
    case BSON_TYPE.UNDEFINED:
    case BSON_TYPE.NULL:
    case BSON_TYPE.MIN_KEY:
    case BSON_TYPE.MAX_KEY:
      return 0;
    case BSON_TYPE.OBJECT_ID:
      return 12;
    case BSON_TYPE.BOOLEAN:
      return 1;
    case BSON_TYPE.REGEX: {
      const e1 = cstringEnd(buf, pos, limit);
      const e2 = cstringEnd(buf, e1 + 1, limit);
      return e2 + 1 - pos;
    }
    case BSON_TYPE.DB_POINTER: {
      const n = int32At(buf, pos, limit);
      if (n < 1) throw new MalformedBsonError();
      return 4 + n + 12;
    }
    case BSON_TYPE.INT32:
      return 4;
    case BSON_TYPE.DECIMAL128:
      return 16;
    default:
      throw new MalformedBsonError(`Type BSON non pris en charge : 0x${type.toString(16)}.`);
  }
}

/** Parcourt les éléments du document BSON qui commence en `start` (en-tête int32 compris). */
export function* rawElements(buf: Buffer, start = 0): Generator<RawElement> {
  const size = int32At(buf, start, buf.length);
  const limit = start + size;
  if (size < 5 || limit > buf.length || buf[limit - 1] !== 0) throw new MalformedBsonError();
  let pos = start + 4;
  while (pos < limit - 1) {
    const type = buf[pos] as number;
    const nameStart = pos + 1;
    const nameEnd = cstringEnd(buf, nameStart, limit);
    const valueStart = nameEnd + 1;
    const valueEnd = valueStart + valueSize(buf, type, valueStart, limit);
    if (valueEnd > limit - 1) throw new MalformedBsonError();
    yield { type, nameStart, nameEnd, valueStart, valueEnd };
    pos = valueEnd;
  }
}

export function elementName(buf: Buffer, el: RawElement): string {
  return buf.toString('utf8', el.nameStart, el.nameEnd);
}

const ID_NAME = Buffer.from('_id');

function isIdName(buf: Buffer, el: RawElement): boolean {
  return el.nameEnd - el.nameStart === 3 && buf.compare(ID_NAME, 0, 3, el.nameStart, el.nameEnd) === 0;
}

/** Élément `_id` d'un document brut (en général le premier), `null` s'il est absent. */
export function findIdElement(buf: Buffer): RawElement | null {
  for (const el of rawElements(buf)) if (isIdName(buf, el)) return el;
  return null;
}

/**
 * `_id` en EJSON canonique (types conservés : `{"$numberInt":"1"}`, `{"$oid":…}`…).
 * Seul l'élément `_id` est désérialisé, jamais le reste du document.
 */
export function idToEJSON(buf: Buffer, el: RawElement): string {
  const value = buf.subarray(el.valueStart, el.valueEnd);
  const total = 4 + 1 + 4 + value.length + 1; // en-tête, type, "_id\0", valeur, fin
  const mini = Buffer.alloc(total);
  mini.writeInt32LE(total, 0);
  mini[4] = el.type;
  ID_NAME.copy(mini, 5);
  mini[8] = 0;
  value.copy(mini, 9);
  mini[total - 1] = 0;
  const doc = BSON.deserialize(mini, { promoteValues: false, promoteLongs: false, promoteBuffers: false, bsonRegExp: true });
  return BSON.EJSON.stringify(doc._id as Document, { relaxed: false });
}

/* ------------------------------------------------------------------ */
/* Chemins de champs différents (sans jamais exposer les valeurs)      */
/* ------------------------------------------------------------------ */

export const MAX_FIELD_PATHS_PER_DOC = 50;
export const FIELD_ORDER_MARKER = '(ordre des champs)';

function sameBytes(a: Buffer, aStart: number, aEnd: number, b: Buffer, bStart: number, bEnd: number): boolean {
  return aEnd - aStart === bEnd - bStart && a.compare(b, bStart, bEnd, aStart, aEnd) === 0;
}

function joinPath(prefix: string, name: string): string {
  return prefix === '' ? name : `${prefix}.${name}`;
}

interface NamedElement {
  name: string;
  el: RawElement;
}

function namedElements(buf: Buffer, start: number): NamedElement[] {
  return [...rawElements(buf, start)].map((el) => ({ name: elementName(buf, el), el }));
}

/**
 * Chemins des champs qui diffèrent entre deux documents BRUTS (comparaison stricte :
 * type BSON, octets et ordre des champs). Un écart d'ordre seul est signalé par
 * `<chemin> (field order)`. Limité à `max` chemins.
 */
export function diffFieldPaths(a: Buffer, b: Buffer, max = MAX_FIELD_PATHS_PER_DOC): string[] {
  const out: string[] = [];
  diffDocuments(a, 0, b, 0, '', out, max);
  return out;
}

function diffDocuments(a: Buffer, aStart: number, b: Buffer, bStart: number, prefix: string, out: string[], max: number): void {
  const la = namedElements(a, aStart);
  const lb = namedElements(b, bStart);
  const mapB = new Map<string, RawElement>();
  let duplicates = false;
  for (const { name, el } of lb) {
    if (mapB.has(name)) duplicates = true;
    mapB.set(name, el);
  }
  const namesA = new Set<string>();
  for (const { name } of la) {
    if (namesA.has(name)) duplicates = true;
    namesA.add(name);
  }
  if (duplicates) {
    // Noms de champs en double : impossible d'apparier les champs de façon fiable.
    if (out.length < max) out.push(prefix === '' ? '(document)' : prefix);
    return;
  }
  for (const { name, el } of la) {
    if (out.length >= max) return;
    const path = joinPath(prefix, name);
    const other = mapB.get(name);
    if (!other) {
      out.push(path);
      continue;
    }
    if (el.type !== other.type) {
      out.push(path);
      continue;
    }
    if (sameBytes(a, el.valueStart, el.valueEnd, b, other.valueStart, other.valueEnd)) continue;
    if (el.type === BSON_TYPE.OBJECT || el.type === BSON_TYPE.ARRAY) {
      const before = out.length;
      diffDocuments(a, el.valueStart, b, other.valueStart, path, out, max);
      if (out.length === before && out.length < max) out.push(path); // filet de sécurité
    } else {
      out.push(path);
    }
  }
  for (const { name } of lb) {
    if (out.length >= max) return;
    if (!namesA.has(name)) out.push(joinPath(prefix, name));
  }
  // Mêmes champs, mêmes valeurs, mais dans un autre ordre.
  if (out.length < max && la.length === lb.length) {
    const sameSet = la.every(({ name }) => mapB.has(name));
    const sameOrder = la.every(({ name }, i) => lb[i]?.name === name);
    if (sameSet && !sameOrder) out.push(prefix === '' ? FIELD_ORDER_MARKER : `${prefix} ${FIELD_ORDER_MARKER}`);
  }
}

/* ------------------------------------------------------------------ */
/* Métadonnées                                                         */
/* ------------------------------------------------------------------ */

/** Valeur BSON -> JSON stable (EJSON relâché : un Int32 et un Long de même valeur sont égaux). */
export function plain(value: unknown): unknown {
  if (value === undefined) return null;
  return BSON.EJSON.serialize(value as Document, { relaxed: true }) as unknown;
}

/** Sérialisation stable : clés de PREMIER niveau triées ; l'ordre interne est conservé (il a un sens). */
export function stableTopLevel(obj: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(obj).sort()) sorted[k] = obj[k];
  return JSON.stringify(plain(sorted));
}

export type CollectionKind = 'collection' | 'view' | 'timeseries';

export interface CollectionMeta {
  name: string;
  type: CollectionKind;
  /** Options normalisées hors validation (sans `uuid`), JSON stable. */
  optionsKey: string;
  /** Validateur + niveau + action, JSON stable ; `null` sans validateur. */
  validatorKey: string | null;
}

const VALIDATION_KEYS = ['validator', 'validationLevel', 'validationAction'] as const;

/** Normalise une entrée de `listCollections`. */
export function normalizeCollectionInfo(info: { name: string; type?: string; options?: Document }): CollectionMeta {
  const type: CollectionKind = info.type === 'view' || info.type === 'timeseries' ? info.type : 'collection';
  const options = { ...(info.options ?? {}) } as Record<string, unknown>;
  delete options.uuid;
  const validation: Record<string, unknown> = {};
  for (const k of VALIDATION_KEYS) {
    if (k in options) {
      validation[k] = options[k];
      delete options[k];
    }
  }
  const hasValidator = validation.validator !== undefined && Object.keys((validation.validator ?? {}) as object).length > 0;
  return {
    name: info.name,
    type,
    optionsKey: stableTopLevel({ ...options, '@type': type }),
    validatorKey: hasValidator ? stableTopLevel(validation) : null,
  };
}

/** Champs d'index ignorés : `v` et `ns` (cf. ARCHITECTURE G), `name` (clé d'appariement), `background` (sans effet). */
const INDEX_IGNORED = new Set(['v', 'ns', 'name', 'background']);
const INDEX_FALSE_IS_ABSENT = new Set(['unique', 'sparse', 'hidden']);

export interface IndexMeta {
  name: string;
  /** Spécification normalisée (clé `key` dans son ordre d'origine), JSON stable. */
  specKey: string;
}

export function normalizeIndex(raw: Document): IndexMeta {
  const spec: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (INDEX_IGNORED.has(k)) continue;
    if (INDEX_FALSE_IS_ABSENT.has(k) && v === false) continue;
    spec[k] = v;
  }
  return { name: String(raw.name), specKey: stableTopLevel(spec) };
}
