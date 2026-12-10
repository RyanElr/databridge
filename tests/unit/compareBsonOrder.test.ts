import { BSON } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { compareBsonValues } from '@/server/compare/bsonOrder';
import { diffFieldPaths, FIELD_ORDER_MARKER, findIdElement, idToEJSON, normalizeCollectionInfo, normalizeIndex, toBuffer } from '@/server/compare/normalize';

const { Int32, Long, Double, Decimal128, ObjectId, MinKey, MaxKey, Binary, Timestamp, BSONSymbol } = BSON;

describe('compareBsonValues (ordre de tri MongoDB)', () => {
  it('ordonne les types selon le rang canonique du serveur', () => {
    const ordered = [
      new MinKey(),
      null,
      new Int32(5),
      'a',
      { a: 1 },
      new Binary(Buffer.from([1])),
      new ObjectId('000000000000000000000001'),
      false,
      new Date(0),
      new Timestamp({ t: 1, i: 1 }),
      new MaxKey(),
    ];
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(compareBsonValues(ordered[i], ordered[i + 1]), `index ${i}`).toBe(-1);
      expect(compareBsonValues(ordered[i + 1], ordered[i]), `index ${i} (inverse)`).toBe(1);
    }
  });

  it('compare les nombres par valeur exacte, tous types confondus', () => {
    expect(compareBsonValues(new Int32(1), new Double(1))).toBe(0);
    expect(compareBsonValues(new Int32(1), Long.fromNumber(1))).toBe(0);
    expect(compareBsonValues(Decimal128.fromString('1.0'), new Double(1))).toBe(0);
    expect(compareBsonValues(new Double(1.5), Decimal128.fromString('1.25'))).toBe(1);
    // 2^53 + 1 n'est pas représentable en double : le Long est strictement plus grand.
    expect(compareBsonValues(new Double(2 ** 53), Long.fromString('9007199254740993'))).toBe(-1);
    expect(compareBsonValues(Long.fromString('9223372036854775807'), new Double(9223372036854775807))).toBe(-1);
    expect(compareBsonValues(Decimal128.fromString('0.1'), new Double(0.1))).toBe(-1); // 0.1 en double vaut un peu plus
    expect(compareBsonValues(new Double(Number.NaN), new Double(Number.NEGATIVE_INFINITY))).toBe(-1);
    expect(compareBsonValues(Decimal128.fromString('NaN'), new Double(Number.NaN))).toBe(0);
    expect(compareBsonValues(new Double(-0), new Int32(0))).toBe(0);
    expect(compareBsonValues(Decimal128.fromString('-Infinity'), new Double(-1e308))).toBe(-1);
    expect(compareBsonValues(Decimal128.fromString('1E+400'), new Double(Number.POSITIVE_INFINITY))).toBe(-1);
    expect(compareBsonValues(new Double(5e-324), Decimal128.fromString('0'))).toBe(1);
  });

  it('compare chaînes, symboles, objets, BinData, dates et timestamps', () => {
    expect(compareBsonValues('B', 'a')).toBe(-1); // octets : majuscules avant minuscules
    expect(compareBsonValues('a', 'ab')).toBe(-1);
    expect(compareBsonValues(new BSONSymbol('a'), 'a')).toBe(0);
    expect(compareBsonValues({ a: 1 }, { a: 1, b: 1 })).toBe(-1);
    expect(compareBsonValues({ a: 'x' }, { a: 2 })).toBe(1); // chaîne > nombre
    expect(compareBsonValues({ b: 0 }, { a: 9 })).toBe(1); // nom de champ
    expect(compareBsonValues(new Binary(Buffer.from([9]), 0), new Binary(Buffer.from([0, 0]), 0))).toBe(-1); // longueur d'abord
    expect(compareBsonValues(new Binary(Buffer.from([9]), 0), new Binary(Buffer.from([0]), 4))).toBe(-1); // puis sous-type
    expect(compareBsonValues(new Date(-1), new Date(0))).toBe(-1);
    expect(compareBsonValues(new Timestamp({ t: 0xffffffff, i: 0 }), new Timestamp({ t: 1, i: 0 }))).toBe(1); // non signé
  });
});

describe('normalize', () => {
  it('extrait le seul _id en EJSON canonique', () => {
    const buf = toBuffer(BSON.serialize({ _id: Long.fromNumber(7), secret: 'value' }));
    const el = findIdElement(buf);
    expect(el).not.toBeNull();
    const ejson = idToEJSON(buf, el!);
    expect(ejson).toBe('{"$numberLong":"7"}');
    expect(ejson).not.toContain('value');
  });

  it('relève les chemins différents sans valeur, y compris l’ordre des champs et le type', () => {
    const a = toBuffer(BSON.serialize({ _id: 1, x: new Int32(1), sub: { p: 'q', r: 's' }, arr: [1, 2] }));
    const b = toBuffer(BSON.serialize({ _id: 1, x: Long.fromNumber(1), sub: { p: 'q', r: 'S' }, arr: [1, 3], extra: true }));
    expect(diffFieldPaths(a, b)).toEqual(['x', 'sub.r', 'arr.1', 'extra']);
    const c = toBuffer(BSON.serialize({ _id: 1, a: 1, b: 2 }));
    const d = toBuffer(BSON.serialize({ _id: 1, b: 2, a: 1 }));
    expect(diffFieldPaths(c, d)).toEqual([FIELD_ORDER_MARKER]);
  });

  it('normalise options et index (uuid, v, ns ignorés ; nombres comparés par valeur)', () => {
    const a = normalizeCollectionInfo({ name: 'c', type: 'collection', options: { capped: true, size: new Int32(4096), uuid: 'x' } as never });
    const b = normalizeCollectionInfo({ name: 'c', type: 'collection', options: { size: Long.fromNumber(4096), capped: true } as never });
    expect(a.optionsKey).toBe(b.optionsKey);
    expect(a.validatorKey).toBeNull();
    const i1 = normalizeIndex({ v: 2, name: 'k', key: { a: new Int32(1), b: -1 }, unique: false, ns: 'x.y' });
    const i2 = normalizeIndex({ v: 1, name: 'k', key: { a: new Double(1), b: -1 } });
    expect(i1.specKey).toBe(i2.specKey);
    const i3 = normalizeIndex({ v: 2, name: 'k', key: { b: -1, a: 1 } });
    expect(i3.specKey).not.toBe(i2.specKey); // l'ordre des clés d'index a un sens
  });
});
