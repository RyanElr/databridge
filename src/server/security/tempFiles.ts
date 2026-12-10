import fs from 'node:fs';
import path from 'node:path';
import { getDataPaths, isInside, type Env } from '../config/paths';
import { ensurePrivateDir, writePrivateFileExclusive } from './fsPerms';

/**
 * Dossiers temporaires par opération : `<dataDir>/tmp/<opId>/` (0700).
 * Les fichiers sensibles (ex. `--config` des outils) y sont créés en `wx` / 0600
 * et supprimés dans le `finally` de l'opération. Balayage des orphelins au démarrage.
 */

const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_FILE = /^[A-Za-z0-9_.-]{1,128}$/;

function assertSafeSegment(value: string, what: string): void {
  if (!SAFE_SEGMENT.test(value)) throw new Error(`${what} invalide pour un dossier temporaire.`);
}

export function opTmpDirPath(opId: string, env: Env = process.env): string {
  assertSafeSegment(opId, 'Identifiant d’opération');
  const { tmpDir } = getDataPaths(env);
  const dir = path.join(tmpDir, opId);
  if (!isInside(tmpDir, dir)) throw new Error('Chemin temporaire hors du dossier attendu.');
  return dir;
}

/** Crée `<dataDir>/tmp/<opId>/` en 0700 (et ses parents). */
export function createOpTmpDir(opId: string, env: Env = process.env): string {
  const { dataDir, tmpDir } = getDataPaths(env);
  ensurePrivateDir(dataDir);
  ensurePrivateDir(tmpDir);
  const dir = opTmpDirPath(opId, env);
  ensurePrivateDir(dir);
  return dir;
}

/**
 * Écrit un fichier privé dans un dossier temporaire d'opération. Échoue si le fichier
 * existe déjà (jamais d'écrasement silencieux).
 */
export async function writeTempSecretFile(dir: string, fileName: string, content: string): Promise<string> {
  if (!SAFE_FILE.test(fileName) || fileName === '.' || fileName === '..') {
    throw new Error('Nom de fichier temporaire invalide.');
  }
  const file = path.join(dir, fileName);
  if (!isInside(dir, file)) throw new Error('Chemin temporaire hors du dossier attendu.');
  await writePrivateFileExclusive(file, content);
  return file;
}

/** Supprime le dossier temporaire d'une opération (sans erreur s'il est absent). */
export async function removeOpTmpDir(opId: string, env: Env = process.env): Promise<void> {
  const dir = opTmpDirPath(opId, env);
  await fs.promises.rm(dir, { recursive: true, force: true });
}

/**
 * Supprime les dossiers `tmp/*` qui n'appartiennent à aucune opération active.
 * Renvoie les noms supprimés.
 */
export async function sweepOrphanTmpDirs(
  activeOpIds: ReadonlySet<string> = new Set(),
  env: Env = process.env,
): Promise<string[]> {
  const { tmpDir } = getDataPaths(env);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(tmpDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (activeOpIds.has(entry.name)) continue;
    const target = path.join(tmpDir, entry.name);
    if (!isInside(tmpDir, target)) continue;
    await fs.promises.rm(target, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}
