import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Droits imposés : dossiers privés 0700, fichiers privés 0600. */
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

/** Sous Windows, les droits POSIX ne s'appliquent pas (ACL du profil utilisateur). */
export const POSIX_PERMS = process.platform !== 'win32';

/** Dossier refusé : accessible à d'autres utilisateurs, à un autre propriétaire ou pas un dossier. */
export class UnsafeFolderError extends Error {
  readonly code = 'UNSAFE_FOLDER';
  /** Raison seule (sans préfixe), pour composer un message propre à l'appelant. */
  readonly problem: string;
  constructor(problem: string) {
    super(`Dossier refusé : ${problem}`);
    this.name = 'UnsafeFolderError';
    this.problem = problem;
  }
}

/**
 * Raison de refuser un dossier EXISTANT (`null` s'il est sûr) : pas un dossier, propriétaire
 * autre que l'utilisateur courant, ou droits accordés au groupe / aux autres (POSIX).
 * Le chemin n'apparaît pas dans le message (affiché tel quel par l'API).
 */
export function existingFolderProblem(dir: string, opts: { uid?: number; posix?: boolean } = {}): string | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch {
    return 'Le dossier ne peut pas être lu.';
  }
  if (!st.isDirectory()) return 'Le chemin existe mais n’est pas un dossier.';
  if (!(opts.posix ?? POSIX_PERMS)) return null;
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  if (st.uid !== uid) return 'Le dossier appartient à un autre utilisateur : choisir un dossier dont vous êtes propriétaire.';
  const mode = st.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    return `Le dossier est accessible à d’autres utilisateurs (mode ${mode.toString(8).padStart(3, '0')}) : le restreindre avec « chmod 700 » ou choisir un autre dossier.`;
  }
  return null;
}

/**
 * Dossier privé :
 * - absent : créé (récursivement) par l'application, puis 0700 forcé sur les seuls dossiers créés ;
 * - existant : JAMAIS modifié ; refusé (`UnsafeFolderError`) s'il appartient à un autre
 *   utilisateur ou s'il est accessible au groupe / aux autres.
 */
export function ensurePrivateDir(dir: string): void {
  const created = fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (created !== undefined) {
    if (!POSIX_PERMS) return;
    // Du premier dossier créé jusqu'au dossier demandé : uniquement ce que l'application a créé.
    const first = path.resolve(created);
    let cur = path.resolve(dir);
    for (;;) {
      fs.chmodSync(cur, DIR_MODE);
      if (cur === first) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return;
  }
  const problem = existingFolderProblem(dir);
  if (problem !== null) throw new UnsafeFolderError(problem);
}

function samePath(a: string, b: string, win: boolean): boolean {
  return win ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function insidePath(child: string, parent: string, win: boolean): boolean {
  const p = win ? path.win32 : path.posix;
  const rel = p.relative(win ? parent.toLowerCase() : parent, win ? child.toLowerCase() : child);
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

/** Dossiers refusés tels quels (ni eux-mêmes ni comme dossier de données). */
const EXACT_FORBIDDEN_POSIX = ['/', '/Users', '/home', '/Volumes', '/var', '/private', '/private/var', '/tmp', '/private/tmp', '/opt', '/mnt', '/media', '/root'];
/** Dossiers système refusés, ainsi que tout ce qu'ils contiennent. */
const TREE_FORBIDDEN_POSIX = ['/System', '/Library', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/dev', '/Applications', '/cores', '/proc', '/sys', '/boot', '/lib', '/lib64', '/snap'];
const TREE_FORBIDDEN_WIN = ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData'];

/**
 * Raison de refuser un dossier choisi par l'utilisateur pour y écrire des données
 * (`null` s'il est acceptable) : racine, dossier personnel lui-même, dossiers système.
 */
export function forbiddenFolderReason(
  dir: string,
  opts: { home?: string; platform?: NodeJS.Platform } = {},
): string | null {
  const platform = opts.platform ?? process.platform;
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const home = p.resolve(opts.home ?? os.homedir());
  const candidates = new Set([p.resolve(dir)]);
  // Liens symboliques (ex. /etc -> /private/etc sur macOS) : le chemin réel compte aussi.
  try {
    if (!opts.platform || opts.platform === process.platform) candidates.add(p.resolve(fs.realpathSync.native(dir)));
  } catch {
    // absent : seul le chemin demandé est contrôlé
  }
  for (const c of candidates) {
    if (win ? /^[A-Za-z]:\\?$/.test(c) : c === '/') return 'La racine d’un disque ne peut pas être utilisée.';
    if (samePath(c, home, win)) return 'Le dossier personnel lui-même ne peut pas être utilisé : choisir un sous-dossier.';
    if (win) {
      if (TREE_FORBIDDEN_WIN.some((f) => insidePath(c, f, true))) return 'Les dossiers système ne peuvent pas être utilisés.';
    } else {
      if (EXACT_FORBIDDEN_POSIX.some((f) => samePath(c, f, false))) return 'Ce dossier système ou partagé ne peut pas être utilisé : choisir un sous-dossier dont vous êtes propriétaire.';
      if (TREE_FORBIDDEN_POSIX.some((f) => insidePath(c, f, false))) return 'Les dossiers système ne peuvent pas être utilisés.';
    }
  }
  return null;
}

/**
 * Avertissement (non bloquant) si le dossier est synchronisé par un service en ligne :
 * iCloud Drive (`Library/Mobile Documents`), Dropbox, OneDrive, Google Drive (dont
 * `Library/CloudStorage` sur macOS). Les sauvegardes contiennent les données des bases.
 */
export function syncedFolderWarning(dir: string): string | null {
  const segments = path.resolve(dir).split(/[\\/]+/).filter(Boolean);
  const lower = segments.map((s) => s.toLowerCase());
  for (let i = 0; i < lower.length; i++) {
    const s = lower[i] as string;
    const next = lower[i + 1];
    let service: string | null = null;
    if (s === 'library' && next === 'mobile documents') service = 'iCloud Drive';
    else if (s === 'library' && next === 'cloudstorage') service = 'un service de stockage en ligne';
    else if (s === 'icloud drive' || s === 'iclouddrive') service = 'iCloud Drive';
    else if (s === 'dropbox' || s.startsWith('dropbox (')) service = 'Dropbox';
    else if (s === 'onedrive' || s.startsWith('onedrive -') || s.startsWith('onedrive-')) service = 'OneDrive';
    else if (s === 'google drive' || s === 'googledrive' || s === 'my drive') service = 'Google Drive';
    if (service) {
      return `Ce dossier semble synchronisé par ${service} : les sauvegardes contiennent les données des bases et seraient copiées dans le cloud. Préférer un dossier local.`;
    }
  }
  return null;
}

/** Force 0600 sur un fichier existant (ignore un fichier absent). */
export function ensurePrivateFile(file: string): void {
  if (!POSIX_PERMS) return;
  try {
    fs.chmodSync(file, FILE_MODE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** Mode POSIX (9 bits bas) d'un chemin, `null` si absent. */
export function modeOf(p: string): number | null {
  try {
    return fs.statSync(p).mode & 0o777;
  } catch {
    return null;
  }
}

/** Vrai si personne d'autre que le propriétaire n'a de droit sur le chemin. */
export function isPrivate(p: string): boolean {
  if (!POSIX_PERMS) return true;
  const mode = modeOf(p);
  return mode !== null && (mode & 0o077) === 0;
}

/**
 * Écrit un fichier privé de façon exclusive : échoue s'il existe déjà (`wx`),
 * créé directement en 0600 (jamais de fenêtre où il serait lisible par d'autres).
 */
export async function writePrivateFileExclusive(file: string, content: string | Uint8Array): Promise<void> {
  const handle = await fs.promises.open(file, 'wx', FILE_MODE);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (POSIX_PERMS) await fs.promises.chmod(file, FILE_MODE);
}
