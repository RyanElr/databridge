import zlib from 'node:zlib';
import { BSON, Long, type Document } from 'mongodb';
import { ARCHIVE_MAGIC, crc64Final, crc64Init, crc64Update } from '@/server/backup/archiveInspect';

/**
 * Fabrique d'archives au format `mongodump --archive --gzip` (tests uniquement) :
 * permet de produire des archives valides, multi-bases, ou volontairement incohérentes.
 */

export interface BuildNs {
  db: string;
  collection: string;
  type?: string;
  options?: Document;
  indexes?: Document[];
  docs: Document[];
  /** Force une valeur de CRC (pour simuler une altération). */
  crcOverride?: bigint;
  /** N'écrit pas la marque de fin de cet espace de noms. */
  omitEof?: boolean;
}

const TERM = Buffer.from([0xff, 0xff, 0xff, 0xff]);

export function buildArchiveRaw(namespaces: BuildNs[], header: Partial<Record<string, unknown>> = {}): Buffer {
  const parts: Buffer[] = [];
  const magic = Buffer.alloc(4);
  magic.writeUInt32LE(ARCHIVE_MAGIC, 0);
  parts.push(magic);
  parts.push(
    Buffer.from(
      BSON.serialize({ concurrent_collections: 4, version: '0.1', server_version: '8.3.16', tool_version: '100.16.1', ...header }),
    ),
  );
  for (const ns of namespaces) {
    const metadata = BSON.EJSON.stringify(
      {
        ...(ns.options ? { options: ns.options } : {}),
        indexes: ns.indexes ?? [{ v: 2, key: { _id: 1 }, name: '_id_' }],
        collectionName: ns.collection,
        type: ns.type ?? 'collection',
      },
      { relaxed: false },
    );
    parts.push(Buffer.from(BSON.serialize({ db: ns.db, collection: ns.collection, metadata, size: 0, type: ns.type ?? 'collection' })));
  }
  parts.push(TERM);
  for (const ns of namespaces) {
    const crc = crc64Init();
    parts.push(Buffer.from(BSON.serialize({ db: ns.db, collection: ns.collection, EOF: false, CRC: Long.fromNumber(0) })));
    for (const d of ns.docs) {
      const raw = Buffer.from(BSON.serialize(d));
      crc64Update(crc, raw);
      parts.push(raw);
    }
    parts.push(TERM);
    if (ns.omitEof) continue;
    const value = ns.crcOverride ?? (ns.docs.length > 0 ? crc64Final(crc) : 0n);
    parts.push(Buffer.from(BSON.serialize({ db: ns.db, collection: ns.collection, EOF: true, CRC: Long.fromBigInt(value) })));
    parts.push(TERM);
  }
  return Buffer.concat(parts);
}

export function buildArchive(namespaces: BuildNs[], header?: Partial<Record<string, unknown>>): Buffer {
  return zlib.gzipSync(buildArchiveRaw(namespaces, header));
}

/** Corps multipart minimal contenant un fichier (et éventuellement un champ texte). */
export function multipartBody(
  file: Buffer,
  opts: { boundary?: string; field?: string; fileName?: string; extraField?: [string, string] } = {},
): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const boundary = opts.boundary ?? `----dbxTestBoundary${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  if (opts.extraField) {
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${opts.extraField[0]}"\r\n\r\n${opts.extraField[1]}\r\n`),
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${opts.field ?? 'file'}"; filename="${opts.fileName ?? 'dump.archive.gz'}"\r\nContent-Type: application/gzip\r\n\r\n`,
    ),
  );
  chunks.push(file);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: new Uint8Array(Buffer.concat(chunks)), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Flux web découpant `buf` en morceaux de taille donnée (frontières coupées volontairement). */
export function chunkedStream(buf: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let off = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (off >= buf.length) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(buf.subarray(off, off + size)));
      off += size;
    },
  });
}
