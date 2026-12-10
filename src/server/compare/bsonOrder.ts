import { BSON } from 'mongodb';
import { BSON_TYPE, rawElements, toBuffer, type RawElement } from './normalize';

/**
 * Ordre de tri MongoDB des valeurs BSON (collation « simple »), sur des octets BRUTS.
 * Utilisé par la jointure-fusion de la comparaison approfondie : il doit reproduire
 * EXACTEMENT l'ordre renvoyé par `find().sort({_id:1}).collation({locale:'simple'})`,
 * y compris pour des `_id` de types mélangés (vérifié contre un serveur réel en test).
 *
 * Règles (serveur MongoDB, `canonicalizeBSONType` puis `compareElementValues`) :
 * 1. rang canonique du type : MinKey < Undefined < Null < nombres < chaînes/symboles < objets
 *    < tableaux < BinData < ObjectId < booléens < dates < Timestamp < RegExp < DBPointer
 *    < Code < CodeWScope < MaxKey ;
 * 2. nombres (Int32, Int64, Double, Decimal128) comparés par VALEUR EXACTE, tous types
 *    confondus ; NaN est inférieur à tout autre nombre et égal à lui-même ; -0 = 0 ;
 * 3. chaînes : octets UTF-8 (memcmp, puis longueur) ;
 * 4. objets et tableaux : élément par élément (rang du type, puis nom du champ, puis valeur),
 *    le plus court est le plus petit ;
 * 5. BinData : longueur, puis sous-type, puis octets ;
 * 6. ObjectId : octets ; booléens : false < true ; dates : entier signé ; Timestamp : entier
 *    non signé ; RegExp : motif puis options ; Code : texte ; CodeWScope : texte puis portée.
 */

/** Rang canonique d'un type BSON (valeurs du serveur). */
export function canonicalRank(type: number): number {
  switch (type) {
    case BSON_TYPE.MIN_KEY:
      return -1;
    case BSON_TYPE.UNDEFINED:
      return 0;
    case BSON_TYPE.NULL:
      return 5;
    case BSON_TYPE.DOUBLE:
    case BSON_TYPE.INT32:
    case BSON_TYPE.INT64:
    case BSON_TYPE.DECIMAL128:
      return 10;
    case BSON_TYPE.STRING:
    case BSON_TYPE.SYMBOL:
      return 15;
    case BSON_TYPE.OBJECT:
      return 20;
    case BSON_TYPE.ARRAY:
      return 25;
    case BSON_TYPE.BINARY:
      return 30;
    case BSON_TYPE.OBJECT_ID:
      return 35;
    case BSON_TYPE.BOOLEAN:
      return 40;
    case BSON_TYPE.DATE:
      return 45;
    case BSON_TYPE.TIMESTAMP:
      return 47;
    case BSON_TYPE.REGEX:
      return 50;
    case BSON_TYPE.DB_POINTER:
      return 55;
    case BSON_TYPE.CODE:
      return 60;
    case BSON_TYPE.CODE_W_SCOPE:
      return 65;
    case BSON_TYPE.MAX_KEY:
      return 127;
    default:
      throw new Error(`Type BSON non pris en charge : 0x${type.toString(16)}.`);
  }
}

const sign = (n: number): -1 | 0 | 1 => (n < 0 ? -1 : n > 0 ? 1 : 0);
const bsign = (n: bigint): -1 | 0 | 1 => (n < 0n ? -1 : n > 0n ? 1 : 0);

/* ------------------------------------------------------------------ */
/* Nombres : comparaison exacte                                        */
/* ------------------------------------------------------------------ */

type Num =
  | { kind: 'nan' }
  | { kind: 'inf'; negative: boolean }
  /** Valeur rationnelle exacte num / den (den > 0). */
  | { kind: 'finite'; num: bigint; den: bigint };

const TWO_53 = 2 ** 53;

function doubleToNum(x: number): Num {
  if (Number.isNaN(x)) return { kind: 'nan' };
  if (!Number.isFinite(x)) return { kind: 'inf', negative: x < 0 };
  if (Number.isInteger(x) && Math.abs(x) < TWO_53) return { kind: 'finite', num: BigInt(x), den: 1n };
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);
  const negative = hi >>> 31 === 1;
  const exp = (hi >>> 20) & 0x7ff;
  let mantissa = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e: number;
  if (exp === 0) {
    e = -1074; // sous-normal
  } else {
    mantissa |= 1n << 52n;
    e = exp - 1075;
  }
  if (negative) mantissa = -mantissa;
  return e >= 0 ? { kind: 'finite', num: mantissa << BigInt(e), den: 1n } : { kind: 'finite', num: mantissa, den: 1n << BigInt(-e) };
}

const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?(?:E([+-]\d+))?$/i;

function decimalToNum(bytes: Buffer): Num {
  const text = new BSON.Decimal128(Buffer.from(bytes)).toString();
  if (/^-?NaN$/i.test(text)) return { kind: 'nan' };
  if (/^-?Inf/i.test(text)) return { kind: 'inf', negative: text.startsWith('-') };
  const m = DECIMAL_RE.exec(text);
  if (!m) throw new Error('Unreadable Decimal128 value.');
  const digits = `${m[2] ?? ''}${m[3] ?? ''}`;
  let coef = BigInt(digits);
  if (m[1] === '-') coef = -coef;
  const exp = Number(m[4] ?? '0') - (m[3]?.length ?? 0);
  return exp >= 0
    ? { kind: 'finite', num: coef * 10n ** BigInt(exp), den: 1n }
    : { kind: 'finite', num: coef, den: 10n ** BigInt(-exp) };
}

function readNum(buf: Buffer, type: number, pos: number): Num {
  switch (type) {
    case BSON_TYPE.INT32:
      return { kind: 'finite', num: BigInt(buf.readInt32LE(pos)), den: 1n };
    case BSON_TYPE.INT64:
      return { kind: 'finite', num: buf.readBigInt64LE(pos), den: 1n };
    case BSON_TYPE.DOUBLE:
      return doubleToNum(buf.readDoubleLE(pos));
    case BSON_TYPE.DECIMAL128:
      return decimalToNum(buf.subarray(pos, pos + 16));
    default:
      throw new Error('Ce n’est pas un nombre.');
  }
}

function numRank(n: Num): number {
  if (n.kind === 'nan') return 0;
  if (n.kind === 'inf') return n.negative ? 1 : 3;
  return 2;
}

export function compareNums(a: Num, b: Num): -1 | 0 | 1 {
  const ra = numRank(a);
  const rb = numRank(b);
  if (ra !== rb) return sign(ra - rb);
  if (a.kind !== 'finite' || b.kind !== 'finite') return 0;
  return bsign(a.num * b.den - b.num * a.den);
}

function compareNumbers(a: Buffer, ta: number, pa: number, b: Buffer, tb: number, pb: number): -1 | 0 | 1 {
  // Chemins rapides exacts.
  if (ta === BSON_TYPE.DOUBLE && tb === BSON_TYPE.DOUBLE) {
    const x = a.readDoubleLE(pa);
    const y = b.readDoubleLE(pb);
    if (Number.isNaN(x) || Number.isNaN(y)) return Number.isNaN(x) ? (Number.isNaN(y) ? 0 : -1) : 1;
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if ((ta === BSON_TYPE.INT32 || ta === BSON_TYPE.INT64) && (tb === BSON_TYPE.INT32 || tb === BSON_TYPE.INT64)) {
    const x = ta === BSON_TYPE.INT32 ? BigInt(a.readInt32LE(pa)) : a.readBigInt64LE(pa);
    const y = tb === BSON_TYPE.INT32 ? BigInt(b.readInt32LE(pb)) : b.readBigInt64LE(pb);
    return bsign(x - y);
  }
  return compareNums(readNum(a, ta, pa), readNum(b, tb, pb));
}

/* ------------------------------------------------------------------ */
/* Autres types                                                        */
/* ------------------------------------------------------------------ */

function bytesCompare(a: Buffer, as: number, ae: number, b: Buffer, bs: number, be: number): -1 | 0 | 1 {
  return sign(a.compare(b, bs, be, as, ae));
}

/** Chaîne BSON (int32 longueur + octets + NUL) : comparaison des octets sans le NUL. */
function compareStrings(a: Buffer, pa: number, b: Buffer, pb: number): -1 | 0 | 1 {
  const la = a.readInt32LE(pa) - 1;
  const lb = b.readInt32LE(pb) - 1;
  return bytesCompare(a, pa + 4, pa + 4 + la, b, pb + 4, pb + 4 + lb);
}

function cstrEnd(buf: Buffer, pos: number): number {
  return buf.indexOf(0, pos);
}

/** Compare deux documents BSON (objets ou tableaux) commençant aux positions indiquées. */
export function compareDocuments(a: Buffer, aStart: number, b: Buffer, bStart: number): -1 | 0 | 1 {
  const ia = rawElements(a, aStart);
  const ib = rawElements(b, bStart);
  for (;;) {
    const ea = ia.next();
    const eb = ib.next();
    if (ea.done) return eb.done ? 0 : -1;
    if (eb.done) return 1;
    const c = compareElements(a, ea.value, b, eb.value, true);
    if (c !== 0) return c;
  }
}

/** Compare deux éléments : rang du type, puis (option) nom du champ, puis valeur. */
export function compareElements(a: Buffer, ea: RawElement, b: Buffer, eb: RawElement, considerName: boolean): -1 | 0 | 1 {
  const r = sign(canonicalRank(ea.type) - canonicalRank(eb.type));
  if (r !== 0) return r;
  if (considerName) {
    const n = bytesCompare(a, ea.nameStart, ea.nameEnd, b, eb.nameStart, eb.nameEnd);
    if (n !== 0) return n;
  }
  return compareValues(a, ea.type, ea.valueStart, b, eb.type, eb.valueStart);
}

/**
 * Compare deux valeurs BSON brutes de MÊME rang canonique (ou de rangs différents :
 * le rang est alors comparé d'abord). `pa` / `pb` : début de la valeur.
 */
export function compareValues(a: Buffer, ta: number, pa: number, b: Buffer, tb: number, pb: number): -1 | 0 | 1 {
  const r = sign(canonicalRank(ta) - canonicalRank(tb));
  if (r !== 0) return r;
  switch (canonicalRank(ta)) {
    case -1: // MinKey
    case 0: // Undefined
    case 5: // Null
    case 127: // MaxKey
      return 0;
    case 10:
      return compareNumbers(a, ta, pa, b, tb, pb);
    case 15: // String / Symbol
    case 60: // Code
      return compareStrings(a, pa, b, pb);
    case 20: // Object
    case 25: // Array
      return compareDocuments(a, pa, b, pb);
    case 30: {
      // BinData : longueur, sous-type, octets.
      const la = a.readInt32LE(pa);
      const lb = b.readInt32LE(pb);
      if (la !== lb) return sign(la - lb);
      return bytesCompare(a, pa + 4, pa + 5 + la, b, pb + 4, pb + 5 + lb);
    }
    case 35: // ObjectId
      return bytesCompare(a, pa, pa + 12, b, pb, pb + 12);
    case 40: // Boolean
      return sign((a[pa] ? 1 : 0) - (b[pb] ? 1 : 0));
    case 45: // Date (int64 signé)
      return bsign(a.readBigInt64LE(pa) - b.readBigInt64LE(pb));
    case 47: // Timestamp (uint64)
      return bsign(a.readBigUInt64LE(pa) - b.readBigUInt64LE(pb));
    case 50: {
      // RegExp : motif, puis options.
      const ea = cstrEnd(a, pa);
      const eb = cstrEnd(b, pb);
      const c = bytesCompare(a, pa, ea, b, pb, eb);
      if (c !== 0) return c;
      return bytesCompare(a, ea + 1, cstrEnd(a, ea + 1), b, eb + 1, cstrEnd(b, eb + 1));
    }
    case 55: {
      // DBPointer : longueur de l'espace de noms, puis octets (espace de noms + ObjectId).
      const la = a.readInt32LE(pa);
      const lb = b.readInt32LE(pb);
      if (la !== lb) return sign(la - lb);
      return bytesCompare(a, pa + 4, pa + 4 + la + 12, b, pb + 4, pb + 4 + lb + 12);
    }
    case 65: {
      // CodeWScope : texte, puis portée.
      const c = compareStrings(a, pa + 4, b, pb + 4);
      if (c !== 0) return c;
      const sa = pa + 4 + 4 + a.readInt32LE(pa + 4);
      const sb = pb + 4 + 4 + b.readInt32LE(pb + 4);
      return compareDocuments(a, sa, b, sb);
    }
    default:
      throw new Error('Type BSON non pris en charge.');
  }
}

/** Valeur `_id` extraite d'un document brut. */
export interface RawId {
  buf: Buffer;
  type: number;
  valueStart: number;
  valueEnd: number;
}

export function rawIdOf(buf: Buffer, el: RawElement): RawId {
  return { buf, type: el.type, valueStart: el.valueStart, valueEnd: el.valueEnd };
}

/** Compare deux `_id` selon l'ordre de tri MongoDB. */
export function compareIds(a: RawId, b: RawId): -1 | 0 | 1 {
  return compareValues(a.buf, a.type, a.valueStart, b.buf, b.type, b.valueStart);
}

/**
 * Compare deux valeurs JavaScript/BSON (pratique pour les tests) : chacune est sérialisée
 * dans `{v: valeur}` puis comparée sur ses octets.
 */
export function compareBsonValues(x: unknown, y: unknown): -1 | 0 | 1 {
  const bx = toBuffer(BSON.serialize({ v: x }));
  const by = toBuffer(BSON.serialize({ v: y }));
  const ex = rawElements(bx).next().value as RawElement;
  const ey = rawElements(by).next().value as RawElement;
  return compareValues(bx, ex.type, ex.valueStart, by, ey.type, ey.valueStart);
}
