/**
 * Lecture en flux d'un corps `multipart/form-data` contenant UN fichier (champ `file`).
 * Le contenu du fichier n'est jamais conservé en mémoire : chaque morceau est remis à
 * `onFileChunk` (qui peut attendre, pour respecter la contre-pression).
 * Les champs texte éventuels sont ignorés (bornés à 64 Kio chacun).
 */

export class MultipartError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'MultipartError';
    this.status = status;
    this.code = code;
  }
}

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_FIELD_BYTES = 64 * 1024;
const MAX_PARTS = 16;

/** Frontière extraite de l'en-tête `Content-Type` (RFC 2046 : 1 à 70 caractères). */
export function boundaryFrom(contentType: string | null): string {
  const m = /;\s*boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/i.exec(contentType ?? '');
  const b = m?.[1] ?? m?.[2];
  if (!b || !/^[0-9A-Za-z'()+_,\-./:=? ]{1,70}$/.test(b)) {
    throw new MultipartError(400, 'BAD_MULTIPART', 'Délimiteur multipart invalide.');
  }
  return b;
}

export interface FilePartInfo {
  fieldName: string;
  fileName: string | null;
  contentType: string | null;
}

export interface MultipartHandlers {
  onFileStart(info: FilePartInfo): Promise<void> | void;
  onFileChunk(chunk: Buffer): Promise<void> | void;
  onFileEnd(): Promise<void> | void;
}

interface PartHeaders {
  name: string | null;
  fileName: string | null;
  contentType: string | null;
}

function parseHeaders(raw: string): PartHeaders {
  const out: PartHeaders = { name: null, fileName: null, contentType: null };
  for (const line of raw.split('\r\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === 'content-disposition') {
      const name = /(?:^|;)\s*name="([^"]*)"/i.exec(value);
      const file = /(?:^|;)\s*filename="([^"]*)"/i.exec(value);
      out.name = name?.[1] ?? null;
      out.fileName = file?.[1] ?? null;
    } else if (key === 'content-type') {
      out.contentType = value.slice(0, 200);
    }
  }
  return out;
}

type State = 'preamble' | 'afterBoundary' | 'headers' | 'body' | 'done';

/**
 * Parcourt le flux. Exige exactement un fichier dans le champ `fileField`.
 * Lève `MultipartError` pour un corps mal formé.
 */
export async function readMultipartFile(
  body: ReadableStream<Uint8Array>,
  boundary: string,
  fileField: string,
  handlers: MultipartHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const delimiter = Buffer.from(`\r\n--${boundary}`, 'latin1');
  const reader = body.getReader();
  // `\r\n` initial : la première frontière peut alors être cherchée comme les suivantes.
  let buf: Buffer = Buffer.from('\r\n', 'latin1');
  let state: State = 'preamble';
  let current: PartHeaders | null = null;
  let isFile = false;
  let fieldBytes = 0;
  let parts = 0;
  let fileSeen = false;
  let ended = false;

  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    for (;;) {
      // Traiter tout ce qui est possible avec le tampon actuel.
      let progressed = true;
      while (progressed) {
        progressed = false;
        if (state === 'preamble') {
          const idx = buf.indexOf(delimiter);
          if (idx === -1) {
            if (buf.length > MAX_HEADER_BYTES) throw new MultipartError(400, 'BAD_MULTIPART', 'Délimiteur multipart introuvable.');
            break;
          }
          buf = buf.subarray(idx + delimiter.length);
          state = 'afterBoundary';
          progressed = true;
        } else if (state === 'afterBoundary') {
          if (buf.length < 2) break;
          const two = buf.subarray(0, 2).toString('latin1');
          if (two === '--') {
            state = 'done';
            break;
          }
          if (two !== '\r\n') throw new MultipartError(400, 'BAD_MULTIPART', 'Corps multipart mal formé.');
          buf = buf.subarray(2);
          state = 'headers';
          progressed = true;
        } else if (state === 'headers') {
          const end = buf.indexOf('\r\n\r\n', 0, 'latin1');
          if (end === -1) {
            if (buf.length > MAX_HEADER_BYTES) throw new MultipartError(400, 'BAD_MULTIPART', 'En-têtes de partie multipart trop volumineux.');
            break;
          }
          parts++;
          if (parts > MAX_PARTS) throw new MultipartError(400, 'BAD_MULTIPART', 'Trop de parties multipart.');
          current = parseHeaders(buf.subarray(0, end).toString('utf8'));
          buf = buf.subarray(end + 4);
          isFile = current.name === fileField && current.fileName !== null;
          if (isFile) {
            if (fileSeen) throw new MultipartError(400, 'BAD_MULTIPART', 'Un seul fichier peut être envoyé à la fois.');
            fileSeen = true;
            await handlers.onFileStart({ fieldName: fileField, fileName: current.fileName, contentType: current.contentType });
          } else if (current.fileName !== null) {
            throw new MultipartError(400, 'BAD_MULTIPART', `Champ de fichier inattendu ; utiliser « ${fileField} ».`);
          }
          fieldBytes = 0;
          state = 'body';
          progressed = true;
        } else if (state === 'body') {
          const idx = buf.indexOf(delimiter);
          if (idx === -1) {
            // Garder de quoi reconnaître une frontière coupée entre deux morceaux.
            const keep = delimiter.length - 1;
            if (buf.length > keep) {
              const out = buf.subarray(0, buf.length - keep);
              buf = Buffer.from(buf.subarray(buf.length - keep));
              await emit(out);
            }
            break;
          }
          await emit(buf.subarray(0, idx));
          buf = buf.subarray(idx + delimiter.length);
          if (isFile) await handlers.onFileEnd();
          isFile = false;
          current = null;
          state = 'afterBoundary';
          progressed = true;
        }
      }
      if (state === 'done') break;
      if (ended) throw new MultipartError(400, 'BAD_MULTIPART', 'Le corps multipart s’est terminé de façon inattendue.');
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) {
        ended = true;
        continue;
      }
      buf = buf.length === 0 ? Buffer.from(value) : Buffer.concat([buf, value]);
    }
    if (!fileSeen) throw new MultipartError(400, 'BAD_MULTIPART', `Aucun fichier dans le champ « ${fileField} ».`);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.cancel().catch(() => {});
  }

  async function emit(chunk: Buffer): Promise<void> {
    if (chunk.length === 0) return;
    if (isFile) {
      await handlers.onFileChunk(chunk);
    } else {
      fieldBytes += chunk.length;
      if (fieldBytes > MAX_FIELD_BYTES) throw new MultipartError(400, 'BAD_MULTIPART', 'Champ texte multipart trop volumineux.');
    }
  }
}
