import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Binary, Decimal128, Long, ObjectId, Timestamp } from 'mongodb';
import { afterAll, describe, expect, it } from 'vitest';
import { crc64Final, crc64Init, crc64Update, inspectArchive } from '@/server/backup/archiveInspect';
import { sameSha256, sha256File } from '@/server/backup/checksum';
import { boundaryFrom, MultipartError, readMultipartFile } from '@/server/backup/multipart';
import { buildArchive, buildArchiveRaw, chunkedStream, multipartBody, type BuildNs } from '../helpers/backupArchive';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbx-backup-unit-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

let n = 0;
function write(buf: Buffer): string {
  const f = path.join(dir, `a${n++}.archive.gz`);
  fs.writeFileSync(f, buf);
  return f;
}

const sample: BuildNs[] = [
  {
    db: 'dbx_test_a',
    collection: 'people',
    indexes: [
      { v: 2, key: { _id: 1 }, name: '_id_' },
      { v: 2, key: { email: 1 }, name: 'email_1', unique: true },
    ],
    docs: [
      { _id: new ObjectId(), email: 'a@x.test', n: Decimal128.fromString('1.25'), l: Long.fromNumber(7) },
      { _id: new ObjectId(), email: 'b@x.test', t: new Timestamp({ t: 1, i: 2 }), b: new Binary(Buffer.from('xy')) },
    ],
  },
  { db: 'dbx_test_a', collection: 'capped', options: { capped: true, size: 4096 }, docs: [{ _id: 1, m: 'x' }] },
  { db: 'dbx_test_a', collection: 'v', type: 'view', options: { viewOn: 'people', pipeline: [] }, indexes: [], docs: [] },
  { db: 'dbx_test_b', collection: 'other', docs: [{ _id: 1 }, { _id: 2 }, { _id: 3 }] },
];

describe('checksum', () => {
  it('sha256File hashes in streaming mode and matches crypto', async () => {
    const buf = crypto.randomBytes(3 * 1024 * 1024 + 17);
    const f = write(buf);
    const expected = crypto.createHash('sha256').update(buf).digest('hex');
    expect(await sha256File(f)).toBe(expected);
    expect(sameSha256(expected, expected.toUpperCase())).toBe(true);
    expect(sameSha256(expected, '0'.repeat(64))).toBe(false);
  });

  it('sha256File honours an aborted signal', async () => {
    const f = write(Buffer.from('abc'));
    const ac = new AbortController();
    ac.abort();
    await expect(sha256File(f, ac.signal)).rejects.toThrow();
  });
});

describe('CRC-64 (Go ECMA)', () => {
  it('matches the CRC-64/XZ check value', () => {
    const s = crc64Init();
    crc64Update(s, Buffer.from('123456789'));
    expect(BigInt.asUintN(64, crc64Final(s)).toString(16)).toBe('995dc9bbdf1939fa');
  });

  it('is incremental', () => {
    const a = crc64Init();
    crc64Update(a, Buffer.from('1234'));
    crc64Update(a, Buffer.from('56789'));
    const b = crc64Init();
    crc64Update(b, Buffer.from('123456789'));
    expect(crc64Final(a)).toBe(crc64Final(b));
  });
});

describe('inspectArchive', () => {
  it('lists namespaces, counts and indexes of a valid archive', async () => {
    const r = await inspectArchive(write(buildArchive(sample)));
    expect(r.ok).toBe(true);
    expect(r.problems).toEqual([]);
    expect(r.databases).toEqual(['dbx_test_a', 'dbx_test_b']);
    expect(r.serverVersion).toBe('8.3.16');
    expect(r.toolVersion).toBe('100.16.1');
    const people = r.namespaces.find((x) => x.collection === 'people');
    expect(people?.documents).toBe(2);
    expect(people?.crc).toBe('ok');
    expect(people?.indexes.map((i) => i.name)).toEqual(['_id_', 'email_1']);
    expect(r.namespaces.find((x) => x.collection === 'capped')?.options).toMatchObject({ capped: true });
    expect(r.namespaces.find((x) => x.collection === 'v')?.type).toBe('view');
    expect(r.totalDocuments).toBe(6);
  });

  it('computes an order-independent digest when asked', async () => {
    const a = await inspectArchive(write(buildArchive(sample)), { digest: true });
    const reordered = sample.map((s) => ({ ...s, docs: [...s.docs].reverse() }));
    const b = await inspectArchive(write(buildArchive(reordered)), { digest: true });
    const da = a.namespaces.find((x) => x.collection === 'people')?.digest;
    expect(da).toBeTruthy();
    expect(b.namespaces.find((x) => x.collection === 'people')?.digest).toBe(da);
  });

  it('detects a CRC mismatch', async () => {
    const bad = sample.map((s) => (s.collection === 'other' ? { ...s, crcOverride: 12345n } : s));
    const r = await inspectArchive(write(buildArchive(bad)));
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toMatch(/Somme de contrôle incorrecte pour l’espace de noms « [^»]*other »/);
  });

  it('detects a missing end marker', async () => {
    const bad = sample.map((s) => (s.collection === 'other' ? { ...s, omitEof: true } : s));
    const r = await inspectArchive(write(buildArchive(bad)));
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toMatch(/est incomplet \(pas de marqueur de fin\)/);
  });

  it('detects a truncated gzip file', async () => {
    const gz = buildArchive(sample);
    const r = await inspectArchive(write(gz.subarray(0, gz.length - 20)));
    expect(r.ok).toBe(false);
    expect(r.problems.length).toBeGreaterThan(0);
  });

  it('detects a flipped byte inside the compressed data', async () => {
    const gz = Buffer.from(buildArchive(sample));
    const pos = Math.floor(gz.length / 2);
    gz[pos] = (gz[pos] as number) ^ 0xff;
    const r = await inspectArchive(write(gz));
    expect(r.ok).toBe(false);
  });

  it('rejects a file that is not an archive', async () => {
    const r1 = await inspectArchive(write(zlib.gzipSync(Buffer.from('hello world, not an archive'))));
    expect(r1.ok).toBe(false);
    expect(r1.problems.join(' ')).toMatch(/pas une archive mongodump \(nombre magique incorrect\)/);
    const r2 = await inspectArchive(write(buildArchiveRaw(sample)));
    expect(r2.ok).toBe(false);
    expect(r2.problems.join(' ')).toMatch(/gzip/);
  });
});

describe('multipart streaming parser', () => {
  async function parse(body: Uint8Array, contentType: string, chunk: number) {
    const received: Buffer[] = [];
    let fileName: string | null = null;
    let ended = 0;
    await readMultipartFile(chunkedStream(body, chunk), boundaryFrom(contentType), 'file', {
      onFileStart: (i) => {
        fileName = i.fileName;
      },
      onFileChunk: (c) => {
        received.push(Buffer.from(c));
      },
      onFileEnd: () => {
        ended++;
      },
    });
    return { data: Buffer.concat(received), fileName, ended };
  }

  it('reassembles the file whatever the chunk size', async () => {
    // Contenu piège : contient des CRLF et un fragment de frontière.
    const file = Buffer.concat([crypto.randomBytes(5000), Buffer.from('\r\n--not-the-boundary\r\n'), crypto.randomBytes(3000)]);
    const { body, contentType } = multipartBody(file, { extraField: ['note', 'hello'] });
    for (const size of [1, 7, 64, 1000, 1 << 20]) {
      const r = await parse(body, contentType, size);
      expect(r.data.equals(file)).toBe(true);
      expect(r.fileName).toBe('dump.archive.gz');
      expect(r.ended).toBe(1);
    }
  });

  it('refuses a truncated body', async () => {
    const { body, contentType } = multipartBody(crypto.randomBytes(1000));
    await expect(parse(body.subarray(0, body.length - 30), contentType, 100)).rejects.toBeInstanceOf(MultipartError);
  });

  it('refuses a body without the file field', async () => {
    const { body, contentType } = multipartBody(Buffer.from('x'), { field: 'other' });
    await expect(parse(body, contentType, 100)).rejects.toThrow(/Champ de fichier inattendu/);
  });

  it('validates the boundary', () => {
    expect(() => boundaryFrom('multipart/form-data')).toThrow(MultipartError);
    expect(boundaryFrom('multipart/form-data; boundary="abc def"')).toBe('abc def');
  });
});
