import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensurePrivateDir } from '../security/fsPerms';

/**
 * Emplacements des données locales (cf. ARCHITECTURE D).
 * - macOS : ~/Library/Application Support/DataBridge
 * - Windows : %APPDATA%\DataBridge
 * - Linux : $XDG_DATA_HOME/databridge (défaut ~/.local/share/databridge)
 * Surcharge : DATABRIDGE_DATA_DIR (chemin absolu, indispensable pour les tests).
 *
 * Reprise de l'ancien nom (cf. `resolveDefaultDataDir`) : si le dossier de l'ancien nom de
 * l'application contient des données et que le nouveau n'en contient pas, l'ancien dossier
 * reste utilisé tel quel. Il n'est ni renommé ni déplacé : l'historique enregistre des
 * chemins absolus (archives de sauvegarde, réglage du dossier des sauvegardes) qu'un
 * renommage rendrait invalides. Rien n'est jamais supprimé.
 *
 * Toutes les fonctions relisent l'environnement à chaque appel (pas d'état de module).
 */

/** Variables d'environnement (sous-ensemble lisible ; Next rend NODE_ENV obligatoire dans ProcessEnv). */
export type Env = Record<string, string | undefined>;

export const APP_DIR_NAME = 'DataBridge';
export const APP_DIR_NAME_LINUX = 'databridge';

/**
 * Noms du dossier de données des versions précédentes (ancien nom de l'application).
 * Conservés UNIQUEMENT pour retrouver les données existantes : ne jamais les réutiliser ailleurs.
 */
export const LEGACY_APP_DIR_NAME = 'SK DataBridge';
export const LEGACY_APP_DIR_NAME_LINUX = 'sk-databridge';

/** Fichier dont la présence indique qu'un dossier de données a déjà servi. */
export const DATA_MARKER_FILE = 'history.db';

function dataDirFor(
  names: { app: string; linux: string },
  platform: NodeJS.Platform,
  env: Env,
  home: string,
): string {
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', names.app);
  }
  if (platform === 'win32') {
    const appData = env.APPDATA && path.win32.isAbsolute(env.APPDATA)
      ? env.APPDATA
      : path.win32.join(home, 'AppData', 'Roaming');
    return path.win32.join(appData, names.app);
  }
  const xdg = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME
    : path.join(home, '.local', 'share');
  return path.join(xdg, names.linux);
}

/** Dossier de données par défaut sous le nom actuel (sans tenir compte de l'ancien nom). */
export function defaultDataDir(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  home: string = os.homedir(),
): string {
  return dataDirFor({ app: APP_DIR_NAME, linux: APP_DIR_NAME_LINUX }, platform, env, home);
}

/** Dossier de données des versions publiées sous l'ancien nom de l'application. */
export function legacyDataDir(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  home: string = os.homedir(),
): string {
  return dataDirFor({ app: LEGACY_APP_DIR_NAME, linux: LEGACY_APP_DIR_NAME_LINUX }, platform, env, home);
}

function hasData(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, DATA_MARKER_FILE)).isFile();
  } catch {
    return false;
  }
}

/**
 * Choix entre le dossier du nom actuel et celui de l'ancien nom (lecture seule, ne crée,
 * ne renomme et ne supprime rien) : l'ancien dossier est retenu seulement s'il contient des
 * données (`history.db`) et que le nouveau n'en contient pas. Ainsi un utilisateur existant
 * retrouve ses connexions, son historique et ses sauvegardes, et une nouvelle installation
 * utilise le nouveau nom.
 */
export function chooseDataDir(current: string, legacy: string): { dir: string; legacy: boolean } {
  if (!hasData(current) && hasData(legacy)) return { dir: legacy, legacy: true };
  return { dir: current, legacy: false };
}

/** Dossier de données par défaut effectif (nom actuel, ou ancien dossier repris). */
export function resolveDefaultDataDir(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  home: string = os.homedir(),
): string {
  return chooseDataDir(defaultDataDir(platform, env, home), legacyDataDir(platform, env, home)).dir;
}

/** Dossier de données effectif (sans le créer). */
export function getDataDir(env: Env = process.env): string {
  const override = env.DATABRIDGE_DATA_DIR;
  if (override !== undefined && override !== '') {
    if (!path.isAbsolute(override)) {
      throw new Error('DATABRIDGE_DATA_DIR doit être un chemin absolu.');
    }
    return path.resolve(override);
  }
  return resolveDefaultDataDir(process.platform, env);
}

export interface DataPaths {
  dataDir: string;
  historyDb: string;
  tmpDir: string;
  backupsDir: string;
}

export function getDataPaths(env: Env = process.env): DataPaths {
  const dataDir = getDataDir(env);
  return {
    dataDir,
    historyDb: path.join(dataDir, 'history.db'),
    tmpDir: path.join(dataDir, 'tmp'),
    backupsDir: path.join(dataDir, 'backups'),
  };
}

/** Crée (si besoin) les dossiers de données en 0700 et renvoie leurs chemins. */
export function ensureDataDirs(env: Env = process.env): DataPaths {
  const p = getDataPaths(env);
  ensurePrivateDir(p.dataDir);
  ensurePrivateDir(p.tmpDir);
  ensurePrivateDir(p.backupsDir);
  return p;
}

/**
 * Vrai si `child` est strictement contenu dans `parent` (après résolution),
 * pour refuser toute sortie de dossier via `..` ou un chemin absolu.
 */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
