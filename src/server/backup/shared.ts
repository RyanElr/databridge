import fs from 'node:fs';
import path from 'node:path';
import { getDataPaths, isInside, type Env } from '../config/paths';
import { resolveBackupDir } from '../config/settings';
import { buildMongoUri, requiresPassword, MissingSecretError } from '../engines/mongodb/uri';
import { ApiError } from '../http/apiErrors';
import type { ToolInfo, ToolName } from '../process/toolLocator';
import { getToolsStatus } from '../process/toolsCache';
import { getRuntime } from '../runtime';
import { getSecretManager } from '../secrets';
import { ensurePrivateDir, UnsafeFolderError } from '../security/fsPerms';
import type { BackupRecord, ConnectionProfile } from '../types';
import type { ArchiveInspection } from './archiveInspect';

/**
 * Outils communs aux services de sauvegarde, d'import et de restauration.
 * Les messages destinés à l'utilisateur sont en anglais (interface en anglais).
 */

export const ARCHIVE_SUFFIX = '.archive.gz';
export const PARTIAL_SUFFIX = '.partial';

/** Erreur d'API en anglais (code stable). */
export function apiError(status: number, code: string, message: string, details?: unknown): ApiError {
  return new ApiError(status, code, message, details);
}

// ---------------------------------------------------------------------------
// État en mémoire (accroché à globalThis comme le runtime : survit au HMR)

interface TicketEntry {
  backupId: string;
  expiresAt: number;
}

interface BackupState {
  /** Tickets de téléchargement, indexés par SHA-256 du ticket (jamais le ticket en clair). */
  tickets: Map<string, TicketEntry>;
  /** Dernière inspection connue par sauvegarde (clé : id, valide pour cette empreinte). */
  inspections: Map<string, { sha256: string; inspection: ArchiveInspection; at: string }>;
}

const STATE_KEY = Symbol.for('databridge.backup-state');

export function backupState(): BackupState {
  const g = globalThis as unknown as Record<symbol, BackupState | undefined>;
  return (g[STATE_KEY] ??= { tickets: new Map(), inspections: new Map() });
}

export function rememberInspection(rec: Pick<BackupRecord, 'id' | 'sha256'>, inspection: ArchiveInspection): void {
  const map = backupState().inspections;
  map.set(rec.id, { sha256: rec.sha256, inspection, at: new Date().toISOString() });
  if (map.size > 200) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
}

export function knownInspection(rec: Pick<BackupRecord, 'id' | 'sha256'>): { inspection: ArchiveInspection; at: string } | null {
  const hit = backupState().inspections.get(rec.id);
  return hit && hit.sha256 === rec.sha256 ? { inspection: hit.inspection, at: hit.at } : null;
}

// ---------------------------------------------------------------------------
// Dossier des sauvegardes

/**
 * Dossier des sauvegardes effectif : créé en 0700 s'il n'existe pas ; s'il existe, refusé
 * (409 `UNSAFE_FOLDER`, rien n'est modifié) s'il appartient à un autre utilisateur ou s'il
 * est accessible à d'autres.
 */
export function backupDir(env: Env = process.env): string {
  const dir = resolveBackupDir(getRuntime().settings(), env);
  try {
    ensurePrivateDir(dir);
  } catch (err) {
    if (err instanceof UnsafeFolderError) throw apiError(409, err.code, `Dossier des sauvegardes refusé. ${err.problem}`);
    throw err;
  }
  return dir;
}

/** Racines autorisées pour servir / supprimer un fichier : réglage actuel et dossier par défaut. */
function allowedRoots(env: Env = process.env): string[] {
  const roots = new Set<string>([path.resolve(getDataPaths(env).backupsDir)]);
  try {
    roots.add(path.resolve(resolveBackupDir(getRuntime().settings(), env)));
  } catch {
    // réglages illisibles : dossier par défaut seulement
  }
  return [...roots];
}

/**
 * Chemin réel d'un fichier de sauvegarde CONNU du dépôt, contrôlé : absolu, fichier ordinaire
 * (pas de lien symbolique), suffixe attendu, situé dans un dossier de sauvegardes autorisé.
 * `null` si le fichier est absent. Lève une 409 si le chemin enregistré n'est pas acceptable.
 */
export async function resolveKnownBackupFile(rec: Pick<BackupRecord, 'filePath'>, env: Env = process.env): Promise<string | null> {
  const p = rec.filePath;
  if (typeof p !== 'string' || !path.isAbsolute(p) || !p.endsWith(ARCHIVE_SUFFIX)) {
    throw apiError(409, 'BACKUP_PATH_REJECTED', 'L’emplacement du fichier de sauvegarde n’est pas valide.');
  }
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (!st.isFile()) throw apiError(409, 'BACKUP_PATH_REJECTED', 'Le fichier de sauvegarde n’est pas un fichier ordinaire.');
  const real = await fs.promises.realpath(p);
  const roots = await Promise.all(
    allowedRoots(env).map(async (r) => {
      try {
        return await fs.promises.realpath(r);
      } catch {
        return r;
      }
    }),
  );
  if (!roots.some((r) => isInside(r, real))) {
    throw apiError(409, 'BACKUP_PATH_REJECTED', 'Le fichier de sauvegarde est hors du dossier des sauvegardes.');
  }
  return real;
}

// ---------------------------------------------------------------------------
// Représentation publique

/** Sauvegarde renvoyée par l'API : jamais le chemin absolu, seulement le nom du fichier. */
export type BackupDTO = Omit<BackupRecord, 'filePath'> & { fileName: string };

export function toBackupDTO(rec: BackupRecord): BackupDTO {
  const { filePath, ...rest } = rec;
  return { ...rest, fileName: path.basename(filePath) };
}

/** Nom de téléchargement proposé : `<base>-<date>.archive.gz`, caractères sûrs uniquement. */
export function downloadFileName(rec: BackupRecord): string {
  const base = (rec.db || 'archive').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) || 'archive';
  const stamp = rec.createdAt.replace(/[^0-9T]/g, '').slice(0, 15);
  return `${base}-${stamp}${ARCHIVE_SUFFIX}`;
}

// ---------------------------------------------------------------------------
// Connexions et outils

/**
 * Clé de verrou d'un serveur : fonction unique partagée par toutes les opérations
 * (`src/server/operations/lockKeys.ts`), réexportée ici pour compatibilité.
 */
export { serverLockKey } from '../operations/lockKeys';

/** URI complète destinée UNIQUEMENT au fichier `--config` (0600), et le mot de passe à masquer. */
export async function toolUriFor(profile: ConnectionProfile): Promise<{ uri: string; password: string | null }> {
  const secret = await (await getSecretManager()).load(profile);
  if (requiresPassword(profile) && (!secret || secret.password.length === 0)) throw new MissingSecretError();
  const password = secret && secret.password.length > 0 && profile.username ? secret.password : null;
  return { uri: buildMongoUri(profile, password), password };
}

/** Outils requis, ou 424 avec la liste des problèmes (sans chemin). */
export async function requireTools<N extends ToolName>(names: readonly N[]): Promise<Record<N, ToolInfo>> {
  const status = await getToolsStatus({ toolsDir: getRuntime().settings().toolsDir });
  const out = {} as Record<N, ToolInfo>;
  const missing: string[] = [];
  for (const n of names) {
    const info = status[n];
    if (info) out[n] = info;
    else missing.push(n);
  }
  if (missing.length > 0) {
    throw apiError(424, 'TOOLS_MISSING', `Outils MongoDB nécessaires absents ou trop anciens : ${missing.join(', ')}.`, {
      tools: missing,
      minVersion: status.minVersion,
    });
  }
  return out;
}

/** Statut des outils pour un contrôle (sans lever). */
export async function toolsCheck<N extends ToolName>(
  names: readonly N[],
): Promise<{ ok: boolean; tools: Partial<Record<N, ToolInfo>>; missing: N[] }> {
  const status = await getToolsStatus({ toolsDir: getRuntime().settings().toolsDir });
  const tools: Partial<Record<N, ToolInfo>> = {};
  const missing: N[] = [];
  for (const n of names) {
    const info = status[n];
    if (info) tools[n] = info;
    else missing.push(n);
  }
  return { ok: missing.length === 0, tools, missing };
}

/** Espace libre (octets) du système de fichiers contenant `dir`, `null` si inconnu. */
export async function freeBytes(dir: string): Promise<number | null> {
  try {
    const s = await fs.promises.statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/** Supprime un fichier créé par l'application (jamais une donnée MongoDB). Ne lève jamais. */
export async function removeFileQuietly(file: string | null | undefined): Promise<void> {
  if (!file) return;
  await fs.promises.rm(file, { force: true }).catch(() => {});
}

/**
 * Supprime les archives partielles (`*.archive.gz.partial`) laissées par un arrêt brutal.
 * À appeler au démarrage (instrumentation), hors opération active. Renvoie le nombre supprimé.
 */
export async function sweepPartialArchives(activeOpIds: ReadonlySet<string> = new Set(), env: Env = process.env): Promise<number> {
  const dirs = new Set<string>([getDataPaths(env).backupsDir]);
  try {
    dirs.add(resolveBackupDir(getRuntime().settings(), env));
  } catch {
    // ignore
  }
  let removed = 0;
  for (const dir of dirs) {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(`${ARCHIVE_SUFFIX}${PARTIAL_SUFFIX}`)) continue;
      const opId = e.name.replace(/^import-/, '').slice(0, -(ARCHIVE_SUFFIX.length + PARTIAL_SUFFIX.length));
      if (activeOpIds.has(opId)) continue;
      const target = path.join(dir, e.name);
      if (!isInside(dir, target)) continue;
      await removeFileQuietly(target);
      removed++;
    }
  }
  return removed;
}
