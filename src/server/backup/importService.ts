import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ApiError } from '../http/apiErrors';
import { isShutdownAbort, OperationCancelledError, type RunHandle } from '../operations/registry';
import { ProgressTracker } from '../operations/progress';
import { getRuntime } from '../runtime';
import { FILE_MODE, POSIX_PERMS } from '../security/fsPerms';
import { redactErrorMessage } from '../security/redact';
import type { BackupRecord, Operation } from '../types';
import { inspectArchive, inspectionToDTO, type ArchiveInspectionDTO } from './archiveInspect';
import { plural } from '../text/fr';
import { existingForKey } from './backupService';
import { createManagedContext } from './opContext';
import { boundaryFrom, MultipartError, readMultipartFile } from './multipart';
import {
  ARCHIVE_SUFFIX,
  PARTIAL_SUFFIX,
  apiError,
  backupDir,
  freeBytes,
  rememberInspection,
  removeFileQuietly,
  toBackupDTO,
  type BackupDTO,
} from './shared';

/**
 * Import d'une archive locale (`mongodump --archive --gzip`) par téléversement multipart
 * EN FLUX : écrite directement en 0600 dans le dossier des sauvegardes, SHA-256 calculé
 * pendant l'écriture, puis inspection (liste des espaces de noms) — rien n'est restauré.
 * Exécuté comme opération `import` du registre (annulable, journalisée, idempotente).
 *
 * Limite de taille : `DATABRIDGE_IMPORT_MAX_BYTES` (octets), 50 Gio par défaut.
 */

export const DEFAULT_IMPORT_MAX_BYTES = 50 * 1024 ** 3;
export const IMPORT_FIELD = 'file';
/** Noms d'espaces de noms gardés dans l'enregistrement de sauvegarde (liste tronquée au-delà). */
export const MAX_RECORDED_NAMESPACES = 1_000;
/** Noms de bases repris dans le libellé `db` d'une archive multi-bases. */
export const MAX_RECORDED_DATABASES = 20;

export function importMaxBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = env.DATABRIDGE_IMPORT_MAX_BYTES;
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_IMPORT_MAX_BYTES;
}

export interface ImportResult {
  opId: string;
  created: boolean;
  operation: Operation;
  /** Sauvegarde créée (`null` si l'opération n'a pas abouti). */
  backup: BackupDTO | null;
  inspection: ArchiveInspectionDTO | null;
}

/** Nom d'origine réduit à des caractères sûrs (journal uniquement, jamais utilisé comme chemin). */
function safeName(name: string | null): string {
  return (name ?? 'archive').replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120) || 'archive';
}

function backupForOp(opId: string): BackupRecord | null {
  return getRuntime().history().backups.list({ origin: 'import', limit: 1000 }).find((b) => b.opId === opId) ?? null;
}

export async function importArchive(req: Request, idempotencyKey: string): Promise<ImportResult> {
  const known = existingForKey(idempotencyKey, 'import');
  if (known) {
    const rec = backupForOp(known.opId);
    return { ...known, backup: rec ? toBackupDTO(rec) : null, inspection: null };
  }

  const boundary = boundaryFrom(req.headers.get('content-type'));
  if (!req.body) throw apiError(400, 'BAD_MULTIPART', 'La requête n’a pas de corps.');
  const max = importMaxBytes();
  const declared = Number(req.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max + 64 * 1024) {
    throw apiError(413, 'PAYLOAD_TOO_LARGE', `L’archive dépasse la taille maximale d’import (${max} octets).`);
  }
  const dir = backupDir();
  const free = await freeBytes(dir);
  if (free !== null && Number.isFinite(declared) && declared > free) {
    throw apiError(507, 'INSUFFICIENT_STORAGE', 'Espace disque libre insuffisant pour cette archive.');
  }

  let failure: ApiError | null = null;
  let outcome: { record: BackupRecord; inspection: ArchiveInspectionDTO } | null = null;
  const body = req.body;
  const registry = getRuntime().registry();
  const submitted = registry.submit({
    type: 'import',
    idempotencyKey,
    locks: [],
    params: { declaredBytes: Number.isFinite(declared) ? declared : null },
    run: async (handle) => {
      try {
        outcome = await runImport(handle, body, boundary, max, Number.isFinite(declared) ? declared : null);
      } catch (err) {
        if (err instanceof ApiError) failure = err;
        throw err;
      }
    },
  });
  if (!submitted.created) {
    const rec = backupForOp(submitted.opId);
    return { opId: submitted.opId, created: false, operation: submitted.operation, backup: rec ? toBackupDTO(rec) : null, inspection: null };
  }

  // L'abandon de la requête par le client annule l'opération.
  const onAbort = () => registry.cancel(submitted.opId);
  req.signal?.addEventListener('abort', onAbort, { once: true });
  const settled = await registry.whenSettled(submitted.opId);
  req.signal?.removeEventListener('abort', onAbort);
  const op = settled ?? submitted.operation;

  if (op.status === 'succeeded' && outcome) {
    const done = outcome as { record: BackupRecord; inspection: ArchiveInspectionDTO };
    return { opId: op.id, created: true, operation: op, backup: toBackupDTO(done.record), inspection: done.inspection };
  }
  if (op.status === 'cancelled') throw apiError(409, 'CANCELLED', 'L’import a été annulé.', { opId: op.id });
  const f = failure as ApiError | null;
  if (f) throw new ApiError(f.status, f.code, f.message, { ...(isRecord(f.details) ? f.details : {}), opId: op.id });
  throw apiError(500, op.error?.code ?? 'IMPORT_FAILED', 'L’import a échoué.', { opId: op.id });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const PHASES = ['uploading', 'inspecting'] as const;

async function runImport(
  handle: RunHandle,
  body: ReadableStream<Uint8Array>,
  boundary: string,
  max: number,
  declared: number | null,
): Promise<{ record: BackupRecord; inspection: ArchiveInspectionDTO }> {
  const history = getRuntime().history();
  const ctx = createManagedContext(handle, 'import', history);
  const started = Date.now();
  const finalFile = path.join(backupDir(), `import-${handle.opId}${ARCHIVE_SUFFIX}`);
  const partial = `${finalFile}${PARTIAL_SUFFIX}`;
  let published = false;
  let fh: fs.promises.FileHandle | null = null;

  try {
    ctx.phase(PHASES[0], 0, PHASES.length);
    const hash = crypto.createHash('sha256');
    const tracker = new ProgressTracker({ bytesTotal: declared });
    let written = 0;
    let originalName: string | null = null;

    try {
      await readMultipartFile(
        body,
        boundary,
        IMPORT_FIELD,
        {
          onFileStart: async (info) => {
            originalName = safeName(info.fileName);
            fh = await fs.promises.open(partial, 'wx', FILE_MODE);
            if (POSIX_PERMS) await fs.promises.chmod(partial, FILE_MODE);
            ctx.log('info', 'app', `Réception de l’archive « ${originalName} ».`);
          },
          onFileChunk: async (chunk) => {
            written += chunk.length;
            if (written > max) throw new MultipartError(413, 'PAYLOAD_TOO_LARGE', `L’archive dépasse la taille maximale d’import (${max} octets).`);
            hash.update(chunk);
            let off = 0;
            while (off < chunk.length) {
              const { bytesWritten } = await (fh as fs.promises.FileHandle).write(chunk, off, chunk.length - off);
              off += bytesWritten;
            }
            tracker.setBytesDone(written);
            ctx.progress(tracker.snapshot());
          },
          onFileEnd: async () => {
            const h = fh as fs.promises.FileHandle | null;
            if (h) {
              await h.sync();
              await h.close();
              fh = null;
            }
          },
        },
        ctx.signal,
      );
    } catch (err) {
      if (ctx.signal.aborted) throw new OperationCancelledError('Import annulé.');
      if (err instanceof MultipartError) throw apiError(err.status, err.code, err.message);
      throw apiError(400, 'UPLOAD_FAILED', 'L’envoi a été interrompu ou n’a pas pu être lu.');
    }
    if (written === 0) throw apiError(422, 'ARCHIVE_INVALID', 'Le fichier envoyé est vide.');
    const sha256 = hash.digest('hex');
    ctx.flushProgress();
    ctx.log('info', 'app', `Received ${written} bytes, SHA-256 ${sha256}.`);

    ctx.phase(PHASES[1], 1, PHASES.length);
    const inspection = await inspectArchive(partial, { signal: ctx.signal });
    if (!inspection.ok) {
      throw apiError(422, 'ARCHIVE_INVALID', `Le fichier n’est pas une archive mongodump gzip valide : ${inspection.problems.join(' ')}`, {
        problems: inspection.problems,
      });
    }
    if (inspection.namespaces.length === 0) throw apiError(422, 'ARCHIVE_INVALID', 'L’archive ne contient aucune collection.');

    await fs.promises.rename(partial, finalFile);
    published = true;
    const single = inspection.databases.length === 1 ? (inspection.databases[0] as string) : null;
    // Listes bornées dans l'enregistrement (l'inspection complète reste disponible pour la restauration).
    const names = single ? inspection.namespaces.map((n) => n.collection) : inspection.namespaces.map((n) => `${n.db}.${n.collection}`);
    const dbs = inspection.databases;
    const dbLabel =
      dbs.length > MAX_RECORDED_DATABASES ? `${dbs.slice(0, MAX_RECORDED_DATABASES).join(', ')} (+${dbs.length - MAX_RECORDED_DATABASES} autres)` : dbs.join(', ');
    if (names.length > MAX_RECORDED_NAMESPACES) {
      ctx.log('warn', 'app', `L’archive contient ${names.length} espaces de noms : seuls les ${MAX_RECORDED_NAMESPACES} premiers sont enregistrés dans la liste des sauvegardes.`);
    }
    const record: BackupRecord = {
      id: randomUUID(),
      opId: handle.opId,
      db: single ?? dbLabel,
      collections: names.slice(0, MAX_RECORDED_NAMESPACES),
      filePath: finalFile,
      sizeBytes: written,
      sha256,
      gzip: true,
      createdAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      origin: 'import',
      toolVersion: inspection.toolVersion ?? 'unknown',
      ...(inspection.serverVersion ? { serverVersion: inspection.serverVersion } : {}),
      status: 'ok',
    };
    history.backups.create(record);
    rememberInspection(record, inspection);
    ctx.log(
      'info',
      'app',
      `Archive « ${originalName ?? 'archive'} » importée : ${plural(inspection.namespaces.length, 'espace de noms', 'espaces de noms')} dans ${plural(inspection.databases.length, 'base', 'bases')}, ${plural(inspection.totalDocuments, 'document', 'documents')}.`,
    );
    return { record, inspection: inspectionToDTO(inspection) };
  } catch (err) {
    if (err instanceof OperationCancelledError || ctx.signal.aborted) {
      const stop = isShutdownAbort(ctx.signal) ? 'Import interrompu : arrêt de l’application.' : 'Import annulé.';
      ctx.log('warn', 'app', `${stop.slice(0, -1)} : le fichier partiel est supprimé.`);
      throw new OperationCancelledError(stop);
    }
    ctx.log('error', 'app', `Échec de l’import : ${redactErrorMessage(err)}`);
    if (published) await removeFileQuietly(finalFile);
    throw err;
  } finally {
    const h = fh as fs.promises.FileHandle | null;
    if (h) await h.close().catch(() => {});
    await removeFileQuietly(partial);
    await ctx.dispose();
  }
}
