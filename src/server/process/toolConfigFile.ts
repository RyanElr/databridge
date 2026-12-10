import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDataPaths, isInside, type Env } from '../config/paths';
import { ensurePrivateDir, isPrivate } from '../security/fsPerms';
import { registerSecret } from '../security/redact';
import { createOpTmpDir, writeTempSecretFile } from '../security/tempFiles';

/**
 * Fichier `--config` des outils MongoDB (cf. ARCHITECTURE F) : l'URI complète (avec
 * identifiants) n'apparaît jamais dans les arguments du processus ni dans `ps`.
 *
 * - Emplacement : `<dataDir>/tmp/<opId>/` (0700), fichier créé en `wx` et 0600.
 * - Contenu : `uri: "<URI>"`, la valeur écrite par `JSON.stringify` (une chaîne JSON est
 *   une chaîne YAML double-quotée valide). Vérifié avec mongodump / mongorestore 100.16.1
 *   et le mot de passe `p@ss:w/rd%#?&"'\ é` encodé par `encodeURIComponent`.
 * - Suppression garantie : `dispose()` (idempotent) dans un `finally`, ou
 *   `withToolConfigFile()` ; les orphelins sont balayés au démarrage (`sweepOrphanTmpDirs`).
 * - Le mot de passe et l'URI sont enregistrés auprès de `redact()` tant que le fichier existe.
 */

export class ToolConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolConfigError';
  }
}

export interface ToolConfigInput {
  /** URI complète, identifiants encodés par `encodeURIComponent`. */
  uri: string;
  /** Mot de passe en clair, s'il y en a un : masqué dans tous les journaux. */
  password?: string | null;
}

export interface ToolConfigHandle {
  /** Chemin absolu du fichier (à passer à `buildDumpArgs` / `buildRestoreArgs`). */
  readonly path: string;
  /** Supprime le fichier et retire les secrets du masquage. Idempotent, ne lève jamais. */
  dispose(): Promise<void>;
}

const CONTROL_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;

/** Contenu YAML du fichier. */
export function buildConfigYaml(uri: string): string {
  if (typeof uri !== 'string' || !/^mongodb(\+srv)?:\/\/\S/i.test(uri)) {
    throw new ToolConfigError('URI MongoDB invalide pour le fichier de configuration.');
  }
  if (CONTROL_RE.test(uri)) throw new ToolConfigError('Caractères de contrôle interdits dans l’URI.');
  if (uri.length > 16_384) throw new ToolConfigError('URI trop longue.');
  return `uri: ${JSON.stringify(uri)}\n`;
}

/**
 * Crée le fichier de configuration dans `dir`, qui doit être un dossier temporaire
 * d'opération sous `<dataDir>/tmp/` (créé en 0700 s'il manque).
 */
export async function createToolConfigFile(
  dir: string,
  input: ToolConfigInput,
  env: Env = process.env,
): Promise<ToolConfigHandle> {
  const content = buildConfigYaml(input.uri);
  const { tmpDir } = getDataPaths(env);
  if (!path.isAbsolute(dir) || !isInside(tmpDir, dir)) {
    throw new ToolConfigError('Le fichier de configuration doit être créé dans le dossier temporaire de l’application.');
  }
  ensurePrivateDir(dir);
  if (!isPrivate(dir)) throw new ToolConfigError('Le dossier temporaire n’est pas privé (0700).');

  const unregister: (() => void)[] = [registerSecret(input.uri)];
  if (input.password) unregister.push(registerSecret(input.password));

  const fileName = `tool-${crypto.randomBytes(12).toString('hex')}.yaml`;
  let file: string;
  try {
    file = await writeTempSecretFile(dir, fileName, content);
  } catch (err) {
    for (const u of unregister) u();
    // Ne jamais laisser un fichier partiellement écrit.
    await fs.promises.rm(path.join(dir, fileName), { force: true }).catch(() => {});
    throw err;
  }

  let disposed = false;
  return {
    path: file,
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        await fs.promises.rm(file, { force: true });
      } catch {
        // Dernier recours : le balayage des orphelins au démarrage.
      } finally {
        for (const u of unregister) u();
      }
    },
  };
}

/** Crée le fichier dans `<dataDir>/tmp/<opId>/`. */
export async function createToolConfigFileForOp(
  opId: string,
  input: ToolConfigInput,
  env: Env = process.env,
): Promise<ToolConfigHandle> {
  const dir = createOpTmpDir(opId, env);
  return createToolConfigFile(dir, input, env);
}

/** Exécute `fn` avec un fichier de configuration supprimé dans tous les cas (succès, échec, annulation). */
export async function withToolConfigFile<T>(
  dir: string,
  input: ToolConfigInput,
  fn: (configPath: string) => Promise<T>,
  env: Env = process.env,
): Promise<T> {
  const handle = await createToolConfigFile(dir, input, env);
  try {
    return await fn(handle.path);
  } finally {
    await handle.dispose();
  }
}
