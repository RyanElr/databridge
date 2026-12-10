import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { BSON, type Document } from 'mongodb';

/**
 * Inspection d'une archive `mongodump --archive --gzip`, SANS rien restaurer.
 *
 * Format (relevé sur mongodump 100.16.1, cf. mongo-tools `archive/`) :
 *   gzip(
 *     magic uint32 LE 0x8199e26d
 *     prélude : BSON { concurrent_collections, version, server_version, tool_version }
 *               puis un BSON par collection { db, collection, metadata: "<EJSON>", size, type }
 *               puis terminateur 0xFFFFFFFF
 *     segments : BSON { db, collection, EOF: false, CRC: 0 } + documents BSON + terminateur
 *                ... (segments entrelacés entre collections)
 *                BSON { db, collection, EOF: true, CRC: <crc64> } + terminateur
 *   )
 * Le CRC de fin d'espace de noms est un CRC-64 ECMA (convention Go `hash/crc64`) de tous
 * les octets des documents de cet espace de noms, dans l'ordre : vérifié sur une vraie archive.
 *
 * Contrôles : en-tête gzip et CRC32 gzip (zlib), nombre magique, longueurs BSON, terminateurs,
 * fin (`EOF`) de chaque espace de noms annoncé, CRC-64 par espace de noms.
 * Lecture en flux : mémoire en O(plus grand document + métadonnées).
 *
 * Plafonds (archive hostile, ex. importée) : 10 000 espaces de noms au plus, nom complet
 * `base.collection` ≤ 255 octets, métadonnées du prélude ≤ 64 Mio au total ; au-delà, arrêt
 * immédiat (`ArchiveFormatError`, rapporté dans `problems`). Liste de problèmes bornée.
 */

export const ARCHIVE_MAGIC = 0x8199e26d;
const TERMINATOR = -1; // 0xFFFFFFFF lu en int32
/** Taille maximale admise pour un document (16 Mio BSON + marge pour les métadonnées). */
const MAX_DOC_BYTES = 48 * 1024 * 1024;
/** Nombre maximal d'espaces de noms (annoncés ou rencontrés) dans une archive. */
export const MAX_ARCHIVE_NAMESPACES = 10_000;
/** Longueur maximale d'un espace de noms `base.collection`, en octets UTF-8 (limite MongoDB). */
export const MAX_ARCHIVE_NAMESPACE_BYTES = 255;
/** Taille cumulée maximale des métadonnées de collections du prélude. */
export const MAX_ARCHIVE_METADATA_BYTES = 64 * 1024 * 1024;
/** Nombre maximal de problèmes rapportés (le reste est résumé). */
export const MAX_REPORTED_PROBLEMS = 50;

export interface ArchiveIndexSpec {
  name: string;
  /** Clé en EJSON canonique (types conservés). */
  key: Record<string, unknown>;
  /** Spécification complète (EJSON canonique), sans `v` ni `ns`. */
  spec: Record<string, unknown>;
}

export interface ArchiveNamespace {
  db: string;
  collection: string;
  /** `collection`, `view`, `timeseries`… tel qu'écrit par mongodump. */
  type: string;
  /** Options de création (EJSON canonique), sans `uuid`. */
  options: Record<string, unknown>;
  indexes: ArchiveIndexSpec[];
  /** Documents réellement lus dans l'archive. */
  documents: number;
  /** Octets BSON (non compressés) des documents. */
  bsonBytes: number;
  /** Fin de flux (`EOF`) rencontrée pour cet espace de noms. */
  complete: boolean;
  /** Contrôle CRC-64 : `ok`, `mismatch`, ou `absent` (CRC nul ou aucune donnée). */
  crc: 'ok' | 'mismatch' | 'absent';
  /** Empreinte de contenu indépendante de l'ordre (option `digest`). */
  digest?: string;
}

export interface ArchiveInspection {
  /** Vrai si l'archive est lisible de bout en bout et cohérente. */
  ok: boolean;
  /** Problèmes détectés (messages en anglais, sans chemin ni secret). */
  problems: string[];
  formatVersion: string | null;
  serverVersion: string | null;
  toolVersion: string | null;
  databases: string[];
  namespaces: ArchiveNamespace[];
  totalDocuments: number;
  totalBsonBytes: number;
  compressedBytes: number;
}

export interface InspectOptions {
  signal?: AbortSignal;
  /** Calcule une empreinte de contenu par collection (vérification après restauration). */
  digest?: boolean;
}

export class ArchiveFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveFormatError';
  }
}

// ---------------------------------------------------------------------------
// CRC-64 ECMA (polynôme réfléchi 0xC96C5795D7870F42), en deux moitiés 32 bits.

const CRC_TABLE_HI = new Uint32Array(256);
const CRC_TABLE_LO = new Uint32Array(256);
(() => {
  const POLY_HI = 0xc96c5795;
  const POLY_LO = 0xd7870f42;
  for (let i = 0; i < 256; i++) {
    let hi = 0;
    let lo = i;
    for (let k = 0; k < 8; k++) {
      const bit = lo & 1;
      lo = ((lo >>> 1) | ((hi & 1) << 31)) >>> 0;
      hi = hi >>> 1;
      if (bit) {
        hi = (hi ^ POLY_HI) >>> 0;
        lo = (lo ^ POLY_LO) >>> 0;
      }
    }
    CRC_TABLE_HI[i] = hi;
    CRC_TABLE_LO[i] = lo;
  }
})();

/** État CRC-64 en cours (valeur interne, déjà inversée). */
export interface Crc64State {
  hi: number;
  lo: number;
}

export function crc64Init(): Crc64State {
  return { hi: 0xffffffff, lo: 0xffffffff };
}

export function crc64Update(state: Crc64State, bytes: Uint8Array): void {
  let { hi, lo } = state;
  for (let i = 0; i < bytes.length; i++) {
    const idx = (lo ^ (bytes[i] as number)) & 0xff;
    lo = (((lo >>> 8) | (hi << 24)) ^ (CRC_TABLE_LO[idx] as number)) >>> 0;
    hi = ((hi >>> 8) ^ (CRC_TABLE_HI[idx] as number)) >>> 0;
  }
  state.hi = hi;
  state.lo = lo;
}

/** Valeur finale, en entier signé 64 bits (comme écrit par mongodump). */
export function crc64Final(state: Crc64State): bigint {
  const hi = BigInt((~state.hi) >>> 0);
  const lo = BigInt((~state.lo) >>> 0);
  return BigInt.asIntN(64, (hi << 32n) | lo);
}

// ---------------------------------------------------------------------------
// Empreinte de contenu indépendante de l'ordre : somme modulo 2^256 des SHA-256 des documents.

export class MultisetDigest {
  private readonly acc = new Uint32Array(8);
  private count = 0;

  add(doc: Uint8Array): void {
    const h = crypto.createHash('sha256').update(doc).digest();
    let carry = 0;
    for (let i = 0; i < 8; i++) {
      const sum = (this.acc[i] as number) + h.readUInt32LE(i * 4) + carry;
      this.acc[i] = sum >>> 0;
      carry = sum > 0xffffffff ? 1 : 0;
    }
    this.count++;
  }

  hex(): string {
    return `${this.count}:${Buffer.from(this.acc.buffer, this.acc.byteOffset, this.acc.byteLength).toString('hex')}`;
  }
}

// ---------------------------------------------------------------------------
// Lecture en flux

class ByteReader {
  private chunks: Buffer[] = [];
  private head = 0; // décalage dans chunks[0]
  private available = 0;
  private done = false;

  constructor(private readonly iterator: AsyncIterator<Buffer>) {}

  /** Attend au moins `n` octets ; faux si le flux se termine avant. */
  async ensure(n: number): Promise<boolean> {
    while (this.available < n) {
      if (this.done) return false;
      const next = await this.iterator.next();
      if (next.done) {
        this.done = true;
        return this.available >= n;
      }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      if (chunk.length > 0) {
        this.chunks.push(chunk);
        this.available += chunk.length;
      }
    }
    return true;
  }

  /** Octets restants à lire (après épuisement du flux). */
  async atEnd(): Promise<boolean> {
    return !(await this.ensure(1));
  }

  peekInt32(): number {
    const first = this.chunks[0] as Buffer;
    if (first.length - this.head >= 4) return first.readInt32LE(this.head);
    return this.copy(4, false).readInt32LE(0);
  }

  read(n: number): Buffer {
    return this.copy(n, true);
  }

  private copy(n: number, consume: boolean): Buffer {
    const first = this.chunks[0] as Buffer;
    if (first.length - this.head >= n) {
      const out = first.subarray(this.head, this.head + n);
      if (consume) this.advance(n);
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    let idx = 0;
    let off = this.head;
    while (filled < n) {
      const c = this.chunks[idx] as Buffer;
      const take = Math.min(c.length - off, n - filled);
      c.copy(out, filled, off, off + take);
      filled += take;
      idx++;
      off = 0;
    }
    if (consume) this.advance(n);
    return out;
  }

  private advance(n: number): void {
    this.available -= n;
    let left = n;
    while (left > 0) {
      const c = this.chunks[0] as Buffer;
      const rest = c.length - this.head;
      if (rest > left) {
        this.head += left;
        return;
      }
      left -= rest;
      this.chunks.shift();
      this.head = 0;
    }
  }
}

function canonical(value: unknown): Record<string, unknown> {
  return JSON.parse(BSON.EJSON.stringify(value as Document, { relaxed: false })) as Record<string, unknown>;
}

interface NsState {
  ns: ArchiveNamespace;
  crc: Crc64State;
  hasData: boolean;
  digest: MultisetDigest | null;
  announced: boolean;
}

function parseMetadata(raw: unknown): { options: Record<string, unknown>; indexes: ArchiveIndexSpec[] } {
  if (typeof raw !== 'string' || raw.length === 0) return { options: {}, indexes: [] };
  let meta: Document;
  try {
    meta = BSON.EJSON.parse(raw, { relaxed: false }) as Document;
  } catch {
    throw new ArchiveFormatError('Métadonnées de collection illisibles dans l’archive.');
  }
  const options = { ...((meta.options ?? {}) as Document) };
  delete options.uuid;
  const indexes: ArchiveIndexSpec[] = [];
  for (const idx of (Array.isArray(meta.indexes) ? meta.indexes : []) as Document[]) {
    const spec = { ...idx };
    delete spec.v;
    delete spec.ns;
    indexes.push({ name: String(idx.name), key: canonical(idx.key ?? {}), spec: canonical(spec) });
  }
  return { options: canonical(options), indexes };
}

function nsKey(db: string, coll: string): string {
  return `${db}\u0000${coll}`;
}

/**
 * Inspecte une archive. Ne lève que pour une annulation (`AbortError`) ou un fichier
 * illisible (ENOENT…) ; toute incohérence de contenu est rapportée dans `problems`.
 */
export async function inspectArchive(file: string, opts: InspectOptions = {}): Promise<ArchiveInspection> {
  opts.signal?.throwIfAborted();
  const stat = await fs.promises.stat(file);
  const result: ArchiveInspection = {
    ok: false,
    problems: [],
    formatVersion: null,
    serverVersion: null,
    toolVersion: null,
    databases: [],
    namespaces: [],
    totalDocuments: 0,
    totalBsonBytes: 0,
    compressedBytes: stat.size,
  };
  const states = new Map<string, NsState>();
  const order: NsState[] = [];

  const source = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
  const gunzip = zlib.createGunzip();
  source.on('error', (err) => gunzip.destroy(err));
  source.pipe(gunzip);
  const onAbort = () => {
    const err = new Error('Inspection de l’archive interrompue.');
    err.name = 'AbortError';
    gunzip.destroy(err);
    source.destroy();
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const reader = new ByteReader(gunzip[Symbol.asyncIterator]() as AsyncIterator<Buffer>);

  const state = (db: string, coll: string, announced: boolean): NsState => {
    const key = nsKey(db, coll);
    let s = states.get(key);
    if (!s) {
      if (db.length === 0 || coll.length === 0) throw new ArchiveFormatError('Nom de base ou de collection vide dans l’archive.');
      if (Buffer.byteLength(db, 'utf8') + 1 + Buffer.byteLength(coll, 'utf8') > MAX_ARCHIVE_NAMESPACE_BYTES) {
        throw new ArchiveFormatError(`Nom d’espace de noms de plus de ${MAX_ARCHIVE_NAMESPACE_BYTES} octets dans l’archive.`);
      }
      if (states.size >= MAX_ARCHIVE_NAMESPACES) {
        throw new ArchiveFormatError(`Trop d’espaces de noms dans l’archive (plus de ${MAX_ARCHIVE_NAMESPACES}).`);
      }
      s = {
        ns: { db, collection: coll, type: 'collection', options: {}, indexes: [], documents: 0, bsonBytes: 0, complete: false, crc: 'absent' },
        crc: crc64Init(),
        hasData: false,
        digest: opts.digest ? new MultisetDigest() : null,
        announced,
      };
      states.set(key, s);
      order.push(s);
    }
    return s;
  };

  const readDoc = async (what: string): Promise<Buffer | null> => {
    if (!(await reader.ensure(4))) throw new ArchiveFormatError(`Archive tronquée pendant la lecture de : ${what}.`);
    const len = reader.peekInt32();
    if (len === TERMINATOR) {
      reader.read(4);
      return null;
    }
    if (len < 5 || len > MAX_DOC_BYTES) throw new ArchiveFormatError(`Longueur BSON invalide dans : ${what}.`);
    if (!(await reader.ensure(len))) throw new ArchiveFormatError(`Archive tronquée pendant la lecture de : ${what}.`);
    const doc = reader.read(len);
    if (doc[len - 1] !== 0) throw new ArchiveFormatError(`Document BSON mal formé dans : ${what}.`);
    return doc;
  };

  const deserialize = (doc: Buffer, what: string): Document => {
    try {
      return BSON.deserialize(doc, { useBigInt64: true });
    } catch {
      throw new ArchiveFormatError(`Document BSON mal formé dans : ${what}.`);
    }
  };

  try {
    if (!(await reader.ensure(4))) throw new ArchiveFormatError('L’archive est vide.');
    const magic = reader.read(4).readUInt32LE(0);
    if (magic !== ARCHIVE_MAGIC) throw new ArchiveFormatError('Ce n’est pas une archive mongodump (nombre magique incorrect).');

    // Prélude
    const headerDoc = await readDoc('en-tête de l’archive');
    if (headerDoc === null) throw new ArchiveFormatError('En-tête de l’archive absent.');
    const header = deserialize(headerDoc, 'en-tête de l’archive');
    result.formatVersion = typeof header.version === 'string' ? header.version : null;
    result.serverVersion = typeof header.server_version === 'string' ? header.server_version : null;
    result.toolVersion = typeof header.tool_version === 'string' ? header.tool_version : null;

    let metadataBytes = 0;
    for (;;) {
      const raw = await readDoc('métadonnées de collection');
      if (raw === null) break;
      metadataBytes += raw.length;
      if (metadataBytes > MAX_ARCHIVE_METADATA_BYTES) {
        throw new ArchiveFormatError(`Métadonnées de collection de plus de ${MAX_ARCHIVE_METADATA_BYTES / (1024 * 1024)} Mio dans l’archive.`);
      }
      const meta = deserialize(raw, 'métadonnées de collection');
      if (typeof meta.db !== 'string' || typeof meta.collection !== 'string') {
        throw new ArchiveFormatError('Métadonnées de collection sans espace de noms.');
      }
      const s = state(meta.db, meta.collection, true);
      s.ns.type = typeof meta.type === 'string' && meta.type ? meta.type : 'collection';
      const parsed = parseMetadata(meta.metadata);
      s.ns.options = parsed.options;
      s.ns.indexes = parsed.indexes;
    }

    // Segments
    while (!(await reader.atEnd())) {
      opts.signal?.throwIfAborted();
      const raw = await readDoc('en-tête d’espace de noms');
      if (raw === null) throw new ArchiveFormatError('Terminateur inattendu entre deux segments d’espace de noms.');
      const nh = deserialize(raw, 'en-tête d’espace de noms');
      if (typeof nh.db !== 'string' || typeof nh.collection !== 'string') {
        throw new ArchiveFormatError('En-tête d’espace de noms sans espace de noms.');
      }
      const s = state(nh.db, nh.collection, false);
      if (s.ns.complete) throw new ArchiveFormatError(`Données après la fin de l’espace de noms « ${nh.db}.${nh.collection} ».`);
      if (nh.EOF === true) {
        s.ns.complete = true;
        const expected = typeof nh.CRC === 'bigint' ? nh.CRC : BigInt(String(nh.CRC ?? 0));
        if (expected === 0n && !s.hasData) s.ns.crc = 'absent';
        else s.ns.crc = expected === crc64Final(s.crc) ? 'ok' : 'mismatch';
        const term = await readDoc('terminateur d’espace de noms');
        if (term !== null) throw new ArchiveFormatError('Terminateur absent après la fin de l’espace de noms.');
        continue;
      }
      for (;;) {
        const doc = await readDoc(`documents de « ${nh.db}.${nh.collection} »`);
        if (doc === null) break;
        crc64Update(s.crc, doc);
        s.digest?.add(doc);
        s.hasData = true;
        s.ns.documents++;
        s.ns.bsonBytes += doc.length;
      }
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError' || opts.signal?.aborted) {
      source.destroy();
      gunzip.destroy();
      throw abortError();
    }
    result.problems.push(describeReadError(err));
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    source.destroy();
    gunzip.destroy();
  }

  for (const s of order) {
    if (s.digest) s.ns.digest = s.digest.hex();
    const name = `${s.ns.db}.${s.ns.collection}`;
    if (!s.ns.complete && result.problems.length === 0) result.problems.push(`L’espace de noms « ${name} » est incomplet (pas de marqueur de fin).`);
    if (s.ns.crc === 'mismatch') result.problems.push(`Somme de contrôle incorrecte pour l’espace de noms « ${name} ».`);
    if (!s.announced) result.problems.push(`L’espace de noms « ${name} » contient des données mais pas de métadonnées.`);
    result.namespaces.push(s.ns);
    result.totalDocuments += s.ns.documents;
    result.totalBsonBytes += s.ns.bsonBytes;
  }
  if (result.problems.length > MAX_REPORTED_PROBLEMS) {
    const extra = result.problems.length - MAX_REPORTED_PROBLEMS;
    result.problems = [...result.problems.slice(0, MAX_REPORTED_PROBLEMS), `… et ${extra < 2 ? '1 autre problème' : `${extra} autres problèmes`}.`];
  }
  result.databases = [...new Set(result.namespaces.map((n) => n.db))].sort();
  result.namespaces.sort((a, b) => (a.db === b.db ? a.collection.localeCompare(b.collection) : a.db.localeCompare(b.db)));
  result.ok = result.problems.length === 0 && result.formatVersion !== null;
  return result;
}

function abortError(): Error {
  const err = new Error('Inspection de l’archive interrompue.');
  err.name = 'AbortError';
  return err;
}

function describeReadError(err: unknown): string {
  if (err instanceof ArchiveFormatError) return err.message;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && code.startsWith('Z_')) return 'Données compressées corrompues ou tronquées (erreur gzip).';
  if (code === 'ENOENT') return 'Le fichier d’archive est absent.';
  return 'L’archive n’a pas pu être lue.';
}

/** Vue publique (API) d'une inspection : sans options ni spécifications complètes. */
export interface ArchiveInspectionDTO {
  ok: boolean;
  problems: string[];
  formatVersion: string | null;
  serverVersion: string | null;
  toolVersion: string | null;
  databases: string[];
  totalDocuments: number;
  totalBsonBytes: number;
  compressedBytes: number;
  namespaces: {
    db: string;
    collection: string;
    type: string;
    documents: number;
    bsonBytes: number;
    indexes: string[];
    complete: boolean;
    crc: 'ok' | 'mismatch' | 'absent';
  }[];
}

export function inspectionToDTO(i: ArchiveInspection): ArchiveInspectionDTO {
  return {
    ok: i.ok,
    problems: [...i.problems],
    formatVersion: i.formatVersion,
    serverVersion: i.serverVersion,
    toolVersion: i.toolVersion,
    databases: [...i.databases],
    totalDocuments: i.totalDocuments,
    totalBsonBytes: i.totalBsonBytes,
    compressedBytes: i.compressedBytes,
    namespaces: i.namespaces.map((n) => ({
      db: n.db,
      collection: n.collection,
      type: n.type,
      documents: n.documents,
      bsonBytes: n.bsonBytes,
      indexes: n.indexes.map((x) => x.name),
      complete: n.complete,
      crc: n.crc,
    })),
  };
}
