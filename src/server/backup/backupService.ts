import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { getEngine, getProfileOr404, withConnectionSession } from '../engines/registry';
import { notFound } from '../http/apiErrors';
import { isShutdownAbort, lockKey, OperationCancelledError, type RunHandle, type SubmitResult } from '../operations/registry';
import { ProgressTracker } from '../operations/progress';
import { buildDumpArgs } from '../process/argBuilder';
import { runTool } from '../process/runner';
import { createToolConfigFile, type ToolConfigHandle } from '../process/toolConfigFile';
import { getRuntime } from '../runtime';
import { FILE_MODE, POSIX_PERMS } from '../security/fsPerms';
import { redactErrorMessage } from '../security/redact';
import type {
  BackupRecord,
  BackupRequest,
  BackupStatus,
  CollectionSummary,
  Operation,
  OperationContext,
  OperationType,
} from '../types';
import { TERMINAL_STATUSES } from '../types';
import { inspectArchive, inspectionToDTO, type ArchiveInspectionDTO } from './archiveInspect';
import { formatBytes, plural } from '../text/fr';
import { sha256File } from './checksum';
import { createManagedContext, type ManagedContext } from './opContext';
import {
  ARCHIVE_SUFFIX,
  PARTIAL_SUFFIX,
  apiError,
  backupDir,
  backupState,
  downloadFileName,
  freeBytes,
  knownInspection,
  rememberInspection,
  removeFileQuietly,
  requireTools,
  resolveKnownBackupFile,
  serverLockKey,
  toBackupDTO,
  toolUriFor,
  type BackupDTO,
} from './shared';

/**
 * Sauvegardes : lancement d'un `mongodump --archive --gzip` comme opération du registre
 * (type `backup`, verrou PARTAGÉ sur la base source : lecture seule), historique,
 * vérification d'intégrité, tickets de téléchargement, suppression du fichier.
 *
 * Rien dans ce module n'écrit dans MongoDB. Les seuls fichiers supprimés sont des fichiers
 * créés par l'application (archive partielle d'un dump annulé ou échoué, archive demandée
 * à la suppression par l'utilisateur).
 */

export const DOWNLOAD_TICKET_TTL_MS = 60_000;

export interface StartResult {
  opId: string;
  created: boolean;
  operation: Operation;
}

/** Opération déjà connue pour cette clé (double soumission) : renvoyée telle quelle. */
export function existingForKey(idempotencyKey: string, type: OperationType): StartResult | null {
  const known = getRuntime().history().operations.getByIdempotencyKey(idempotencyKey);
  if (!known) return null;
  if (known.type !== type) {
    throw apiError(409, 'IDEMPOTENCY_CONFLICT', 'Cette clé d’idempotence a déjà servi pour une autre requête.');
  }
  const live = getRuntime().registry().get(known.id);
  const { params: _p, docsDone: _d, bytesDone: _b, ...op } = known;
  return { opId: known.id, created: false, operation: live ?? op };
}

function toStart(r: SubmitResult): StartResult {
  return { opId: r.opId, created: r.created, operation: r.operation };
}

// ---------------------------------------------------------------------------
// Lancement

function selectionOf(req: BackupRequest, available: CollectionSummary[]): string[] {
  const names = available.map((c) => c.name);
  if (req.collections === 'all') return names;
  const set = new Set(names);
  const missing = req.collections.filter((c) => !set.has(c));
  if (missing.length > 0) {
    throw apiError(422, 'COLLECTIONS_NOT_FOUND', `Collections introuvables dans la base « ${req.db} » : ${missing.slice(0, 20).join(', ')}.`, {
      missing,
    });
  }
  return [...req.collections];
}

/** POST /api/backups : valide, puis soumet l'opération. Ne lit que des métadonnées. */
export async function startBackup(req: BackupRequest, idempotencyKey: string): Promise<StartResult> {
  const known = existingForKey(idempotencyKey, 'backup');
  if (known) return known;

  getProfileOr404(req.connectionId);
  await requireTools(['mongodump']);
  const prep = await withConnectionSession(req.connectionId, async (session) => {
    const [identity, collections] = await Promise.all([session.identity(), session.listCollections(req.db)]);
    return { identity, collections };
  });
  if (prep.collections.length === 0) {
    throw apiError(404, 'DATABASE_NOT_FOUND', `La base « ${req.db} » n’existe pas ou ne contient aucune collection.`);
  }
  const selected = selectionOf(req, prep.collections);

  const result = getRuntime()
    .registry()
    .submit({
      type: 'backup',
      idempotencyKey,
      locks: [{ key: lockKey(serverLockKey(prep.identity, req.connectionId), req.db), mode: 'shared' }],
      sourceRef: { connectionId: req.connectionId, db: req.db, ...(req.collections === 'all' ? {} : { collections: selected }) },
      params: {
        connectionId: req.connectionId,
        db: req.db,
        collections: req.collections,
        ...(req.collections === 'all' ? {} : { sourceCollections: selected }),
        tuning: req.tuning,
      },
      run: (handle) => runBackup(handle, req),
    });
  return toStart(result);
}

// ---------------------------------------------------------------------------
// Exécution

const PHASES = ['preparing', 'dumping', 'checksum', 'inspecting'] as const;

async function createPrivateEmptyFile(file: string): Promise<void> {
  const h = await fs.promises.open(file, 'wx', FILE_MODE);
  await h.close();
  if (POSIX_PERMS) await fs.promises.chmod(file, FILE_MODE);
}

/** Corps de l'opération soumise au registre : contexte géré, exécution par le moteur, nettoyage. */
async function runBackup(handle: RunHandle, req: BackupRequest): Promise<void> {
  const ctx = createManagedContext(handle, 'backup', getRuntime().history());
  try {
    const engine = await getEngine(getProfileOr404(req.connectionId).engine);
    await engine.backup.dump(req, ctx);
  } finally {
    await ctx.dispose();
  }
}

/**
 * Exécution d'une sauvegarde dans un contexte d'opération (fournisseur `backup.dump` du moteur
 * MongoDB) : mongodump vers une archive partielle 0600, SHA-256, inspection, publication
 * atomique, `BackupRecord` enregistré et renvoyé. Lecture seule côté MongoDB. Le dossier
 * temporaire du contexte est libéré par son propriétaire (`runBackup`).
 */
export async function executeBackup(req: BackupRequest, ctx: OperationContext): Promise<BackupRecord> {
  const rt = getRuntime();
  const history = rt.history();
  const flushProgress = () => (ctx as Partial<ManagedContext>).flushProgress?.();
  const started = Date.now();
  let partial: string | null = null;
  let finalFile: string | null = null;
  let recorded = false;
  let config: ToolConfigHandle | null = null;
  let tracker: ProgressTracker | null = null;
  /** Taille mesurée (dataSize) de chaque collection sauvegardée, pour l'historique. */
  const sizes = new Map<string, number | null>();

  try {
    // 1. Préparation : outils, profil, collections relues juste avant le dump.
    ctx.phase(PHASES[0], 0, PHASES.length);
    const tools = await requireTools(['mongodump']);
    const profile = getProfileOr404(req.connectionId);
    const meta = await withConnectionSession(req.connectionId, async (session) => {
      const [info, collections] = await Promise.all([session.serverInfo(), session.listCollections(req.db)]);
      return { serverVersion: info.version.raw, topology: info.topology, collections };
    });
    if (meta.collections.length === 0) {
      throw apiError(404, 'DATABASE_NOT_FOUND', `La base « ${req.db} » n’existe pas ou ne contient aucune collection.`);
    }
    const selected = selectionOf(req, meta.collections);
    const chosen = meta.collections.filter((c) => selected.includes(c.name));
    const dataBytes = chosen.reduce((s, c) => s + (c.dataSize ?? 0), 0);
    ctx.log('info', 'app', `Sauvegarde de ${plural(chosen.length, 'collection', 'collections')} de la base « ${req.db} » (serveur ${meta.serverVersion}).`);

    const dir = backupDir();
    const free = await freeBytes(dir);
    if (free !== null && dataBytes > 0 && free < dataBytes) {
      ctx.warn('LOW_DISK_SPACE', `L’espace disque libre est inférieur à la taille non compressée des données de la base « ${req.db} » ; la sauvegarde risque d’échouer.`);
    }
    finalFile = path.join(dir, `${ctx.opId}${ARCHIVE_SUFFIX}`);
    partial = `${finalFile}${PARTIAL_SUFFIX}`;
    await createPrivateEmptyFile(partial);
    ctx.throwIfCancelled();

    // 2. Dump.
    ctx.phase(PHASES[1], 1, PHASES.length);
    const { uri, password } = await toolUriFor(profile);
    config = await createToolConfigFile(ctx.tmpDir, { uri, password });
    tracker = new ProgressTracker({
      collections: chosen
        .filter((c) => c.type !== 'view')
        .map((c) => ({ ns: `${req.db}.${c.name}`, docsTotal: c.count, bytesTotal: c.dataSize })),
    });
    for (const c of chosen) sizes.set(`${req.db}.${c.name}`, c.dataSize);
    ctx.recordCollections?.((c) => (sizes.has(c.ns) ? { sourceNs: c.ns, targetNs: null, bytes: sizes.get(c.ns) ?? null } : null));
    ctx.progress(tracker.snapshot());
    const args = buildDumpArgs({
      configFile: config.path,
      archiveFile: partial,
      db: req.db,
      selection: req.collections === 'all' ? 'all' : { selected, available: meta.collections.map((c) => c.name) },
      ...(req.tuning.readPreference ? { readPreference: req.tuning.readPreference } : {}),
      ...(req.tuning.numParallelCollections ? { numParallelCollections: req.tuning.numParallelCollections } : {}),
    });
    const run = await runTool({
      executable: tools.mongodump.path,
      args,
      signal: ctx.signal,
      secrets: password ? [password, uri] : [uri],
      sink: { log: ctx.log, progress: ctx.progress },
      tracker,
    });
    await config.dispose();
    config = null;
    if (run.outcome === 'cancelled' || ctx.signal.aborted) throw new OperationCancelledError('Sauvegarde annulée.');
    if (run.outcome !== 'succeeded') {
      throw apiError(502, 'DUMP_FAILED', `Échec de mongodump : ${run.lastError ?? 'erreur inconnue'}`);
    }
    if (POSIX_PERMS) await fs.promises.chmod(partial, FILE_MODE);
    flushProgress();

    // 3. Empreinte et taille.
    ctx.phase(PHASES[2], 2, PHASES.length);
    const sha256 = await sha256File(partial, ctx.signal);
    const sizeBytes = (await fs.promises.stat(/*turbopackIgnore: true*/ partial)).size;

    // 4. Inspection : l'archive doit être lisible et cohérente avec ce que l'outil a écrit.
    ctx.phase(PHASES[3], 3, PHASES.length);
    const inspection = await inspectArchive(partial, { signal: ctx.signal });
    if (!inspection.ok) {
      throw apiError(500, 'ARCHIVE_INVALID', `L’archive produite n’est pas valide : ${inspection.problems.join(' ')}`);
    }
    for (const c of run.collections) {
      const ns = inspection.namespaces.find((n) => `${n.db}.${n.collection}` === c.ns);
      if (c.docs !== null && ns && ns.documents !== c.docs) {
        throw apiError(500, 'ARCHIVE_INVALID', `Nombre de documents incohérent pour « ${c.ns} » (outil : ${c.docs}, archive : ${ns.documents}).`);
      }
    }

    // Publication atomique : le fichier final n'existe qu'une fois complet et vérifié.
    await fs.promises.rename(partial, finalFile);
    partial = null;
    const record: BackupRecord = {
      id: randomUUID(),
      opId: ctx.opId,
      connectionId: req.connectionId,
      db: req.db,
      collections: req.collections === 'all' ? 'all' : selected,
      filePath: finalFile,
      sizeBytes,
      sha256,
      gzip: true,
      createdAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      origin: 'backup',
      toolVersion: tools.mongodump.version,
      serverVersion: meta.serverVersion,
      status: 'ok',
    };
    history.backups.create(record);
    recorded = true;
    rememberInspection(record, inspection);
    // Volume lu (historique) : documents et octets BSON de l'archive, mesurés par l'inspection.
    history.operations.update(ctx.opId, {
      docsDone: inspection.totalDocuments,
      bytesDone: inspection.namespaces.reduce((s, n) => s + n.bsonBytes, 0),
    });
    history.operations.upsertCollections(
      ctx.opId,
      inspection.namespaces.map((n) => ({
        sourceNs: `${n.db}.${n.collection}`,
        targetNs: null,
        docsTotal: n.documents,
        docsDone: n.documents,
        bytes: n.bsonBytes,
        status: 'done' as const,
      })),
    );
    ctx.log(
      'info',
      'app',
      `Sauvegarde de la base « ${req.db} » terminée : ${plural(inspection.totalDocuments, 'document', 'documents')} dans ${plural(inspection.namespaces.length, 'espace de noms', 'espaces de noms')}, ${formatBytes(sizeBytes)}, SHA-256 ${sha256}.`,
    );
    return record;
  } catch (err) {
    if (err instanceof OperationCancelledError || ctx.signal.aborted) {
      const stop = isShutdownAbort(ctx.signal) ? 'Sauvegarde interrompue : arrêt de l’application.' : 'Sauvegarde annulée.';
      ctx.log('warn', 'app', `${stop.slice(0, -1)} : l’archive partielle de la base « ${req.db} » est supprimée.`);
      throw new OperationCancelledError(stop);
    }
    ctx.log('error', 'app', `Échec de la sauvegarde de la base « ${req.db} » : ${redactErrorMessage(err)}`);
    throw err;
  } finally {
    if (tracker && !recorded) {
      // Arrêt avant la fin : compteurs au moment de l'arrêt persistés (quel que soit le statut),
      // puis collections non terminées marquées en échec. Après un succès, le bilan mesuré par
      // l'inspection de l'archive (enregistré plus haut) n'est pas écrasé.
      ctx.progress(tracker.snapshot());
      ctx.persistProgress?.();
      try {
        history.operations.upsertCollections(
          ctx.opId,
          tracker.snapshot().collections.map((c) => ({
            sourceNs: c.ns,
            targetNs: null,
            docsTotal: c.docsTotal,
            docsDone: c.docsDone,
            bytes: sizes.get(c.ns) ?? null,
            status: c.status === 'done' ? 'done' : 'failed',
          })),
        );
      } catch {
        // ignore
      }
    }
    await config?.dispose();
    // Archive créée par l'application et non publiée : supprimée (jamais une donnée MongoDB).
    await removeFileQuietly(partial);
    if (!recorded) await removeFileQuietly(finalFile);
  }
}

// ---------------------------------------------------------------------------
// Consultation

export interface BackupListQuery {
  connectionId?: string;
  origin?: BackupRecord['origin'];
  limit?: number;
}

export function listBackups(q: BackupListQuery = {}): BackupDTO[] {
  return getRuntime().history().backups.list(q).map(toBackupDTO);
}

export function getBackupOr404(id: string): BackupRecord {
  const rec = getRuntime().history().backups.get(id);
  if (!rec) throw notFound('Sauvegarde introuvable.');
  return rec;
}

export interface BackupDetail {
  backup: BackupDTO;
  /** Dernière inspection connue pendant cette session (`null` : lancer une vérification). */
  inspection: ArchiveInspectionDTO | null;
  inspectedAt: string | null;
}

export function getBackupDetail(id: string): BackupDetail {
  const rec = getBackupOr404(id);
  const known = knownInspection(rec);
  return {
    backup: toBackupDTO(rec),
    inspection: known ? inspectionToDTO(known.inspection) : null,
    inspectedAt: known?.at ?? null,
  };
}

// ---------------------------------------------------------------------------
// Vérification d'intégrité

export interface VerifyResult {
  id: string;
  status: BackupStatus;
  checkedAt: string;
  sha256: { expected: string; actual: string | null; match: boolean };
  sizeBytes: { expected: number; actual: number | null };
  inspection: ArchiveInspectionDTO | null;
  problems: string[];
}

/** Recalcule le SHA-256 et inspecte l'archive ; met à jour le statut (`ok` / `corrupted` / `missing`). */
export async function verifyBackup(id: string, signal?: AbortSignal): Promise<VerifyResult> {
  const rec = getBackupOr404(id);
  const repo = getRuntime().history().backups;
  const checkedAt = new Date().toISOString();
  const file = await resolveKnownBackupFile(rec);
  if (file === null) {
    repo.setStatus(id, 'missing');
    return {
      id,
      status: 'missing',
      checkedAt,
      sha256: { expected: rec.sha256, actual: null, match: false },
      sizeBytes: { expected: rec.sizeBytes, actual: null },
      inspection: null,
      problems: ['Le fichier d’archive est absent.'],
    };
  }
  const [actual, stat] = await Promise.all([sha256File(file, signal), fs.promises.stat(file)]);
  const match = crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(rec.sha256.toLowerCase()));
  const inspection = await inspectArchive(file, { signal });
  const problems: string[] = [];
  if (!match) problems.push('La somme de contrôle SHA-256 ne correspond pas à la valeur enregistrée : le fichier a été modifié ou endommagé.');
  if (stat.size !== rec.sizeBytes) problems.push('La taille du fichier diffère de la taille enregistrée.');
  problems.push(...inspection.problems);
  const status: BackupStatus = match && inspection.ok ? 'ok' : 'corrupted';
  repo.setStatus(id, status);
  if (match) rememberInspection(rec, inspection);
  return {
    id,
    status,
    checkedAt,
    sha256: { expected: rec.sha256, actual, match },
    sizeBytes: { expected: rec.sizeBytes, actual: stat.size },
    inspection: inspectionToDTO(inspection),
    problems,
  };
}

// ---------------------------------------------------------------------------
// Suppression

/** Vrai si une opération active utilise cette sauvegarde (restauration en cours, opération d'origine). */
function backupInUse(rec: BackupRecord): boolean {
  const rt = getRuntime();
  const active = (s: string) => !TERMINAL_STATUSES.includes(s as never);
  if (rec.opId) {
    const op = rt.registry().get(rec.opId);
    if (op && active(op.status)) return true;
  }
  const ops = rt.history().operations.list({ type: 'restore', limit: 500 });
  return ops.some((o) => active(o.status) && o.params.backupId === rec.id);
}

export interface DeleteResult {
  id: string;
  deleted: true;
  fileRemoved: boolean;
}

/**
 * Supprime le FICHIER de sauvegarde puis son enregistrement. Confirmation : nom de la base
 * sauvegardée (ou identifiant de la sauvegarde). Ne touche jamais à MongoDB.
 */
export async function deleteBackup(id: string, confirmation: string): Promise<DeleteResult> {
  const rec = getBackupOr404(id);
  if (confirmation !== rec.db && confirmation !== rec.id) {
    throw apiError(422, 'CONFIRMATION_MISMATCH', 'La confirmation ne correspond pas : saisir le nom de la base de cette sauvegarde.');
  }
  if (backupInUse(rec)) {
    throw apiError(409, 'BACKUP_IN_USE', 'Cette sauvegarde est utilisée par une opération en cours.');
  }
  const file = await resolveKnownBackupFile(rec);
  let fileRemoved = false;
  if (file !== null) {
    await fs.promises.rm(file);
    fileRemoved = true;
  }
  getRuntime().history().backups.delete(id);
  const state = backupState();
  state.inspections.delete(id);
  for (const [k, t] of state.tickets) if (t.backupId === id) state.tickets.delete(k);
  return { id, deleted: true, fileRemoved };
}

// ---------------------------------------------------------------------------
// Téléchargement par ticket à usage unique

const hashTicket = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

function purgeTickets(now = Date.now()): void {
  const tickets = backupState().tickets;
  for (const [k, t] of tickets) if (t.expiresAt <= now) tickets.delete(k);
}

export interface DownloadTicket {
  ticket: string;
  expiresAt: string;
  /** URL relative à ouvrir telle quelle (lien de téléchargement). */
  url: string;
}

export async function issueDownloadTicket(id: string): Promise<DownloadTicket> {
  const rec = getBackupOr404(id);
  const file = await resolveKnownBackupFile(rec);
  if (file === null) {
    getRuntime().history().backups.setStatus(id, 'missing');
    throw apiError(410, 'BACKUP_FILE_MISSING', 'Le fichier d’archive est absent.');
  }
  purgeTickets();
  const ticket = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + DOWNLOAD_TICKET_TTL_MS;
  backupState().tickets.set(hashTicket(ticket), { backupId: id, expiresAt });
  return {
    ticket,
    expiresAt: new Date(expiresAt).toISOString(),
    url: `/api/backups/${encodeURIComponent(id)}/download?ticket=${ticket}`,
  };
}

/** Consomme le ticket (usage unique, même s'il est refusé ensuite). */
function consumeTicket(id: string, ticket: string): void {
  const tickets = backupState().tickets;
  const key = hashTicket(ticket);
  const entry = tickets.get(key);
  tickets.delete(key);
  if (!entry || entry.expiresAt <= Date.now() || entry.backupId !== id) {
    throw apiError(403, 'INVALID_TICKET', 'Le lien de téléchargement est invalide ou a expiré.');
  }
}

/** Réponse en flux du fichier (jamais chargé en mémoire). */
export async function downloadBackup(id: string, ticket: string): Promise<Response> {
  consumeTicket(id, ticket);
  const rec = getBackupOr404(id);
  const file = await resolveKnownBackupFile(rec);
  if (file === null) throw apiError(410, 'BACKUP_FILE_MISSING', 'Le fichier d’archive est absent.');
  const fh = await fs.promises.open(file, 'r');
  let size: number;
  try {
    size = (await fh.stat()).size;
  } catch (err) {
    await fh.close();
    throw err;
  }
  const stream = fh.createReadStream({ highWaterMark: 1024 * 1024, autoClose: true });
  const body = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/gzip',
      'Content-Length': String(size),
      'Content-Disposition': `attachment; filename="${downloadFileName(rec)}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
