import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Dossier de données de l'application de bureau (fonctions pures, sans dépendance Electron).
 *
 * Choix : le MÊME dossier qu'en mode navigateur (`src/server/config/paths.ts`), pour que
 * l'utilisateur retrouve ses connexions, son historique et ses sauvegardes d'un mode à l'autre :
 * - macOS : ~/Library/Application Support/DataBridge (= `app.getPath('userData')` d'Electron
 *   pour une application nommée « DataBridge ») ;
 * - Windows : %APPDATA%\DataBridge (idem) ;
 * - Linux : $XDG_DATA_HOME/databridge (Electron utiliserait ~/.config/DataBridge : on suit
 *   le mode navigateur).
 * `DATABRIDGE_DATA_DIR` (chemin absolu) a priorité, comme côté serveur.
 *
 * Reprise de l'ancien nom, identique au serveur : le dossier de l'ancien nom est utilisé tel
 * quel s'il contient des données (`history.db`) et que le nouveau n'en contient pas. Il n'est
 * jamais renommé, déplacé ni supprimé (l'historique y référence des chemins absolus).
 *
 * La cohérence avec `defaultDataDir()` du serveur est vérifiée par un test unitaire.
 */

export const APP_NAME = 'DataBridge';
export const APP_DIR_NAME_LINUX = 'databridge';
/** Ancien nom de l'application : sert UNIQUEMENT à retrouver un dossier de données existant. */
export const LEGACY_APP_NAME = 'SK DataBridge';
export const LEGACY_APP_DIR_NAME_LINUX = 'sk-databridge';
const DATA_MARKER_FILE = 'history.db';

export type Env = Record<string, string | undefined>;

function dirFor(appName: string, linuxName: string, platform: NodeJS.Platform, env: Env, home: string): string {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', appName);
  if (platform === 'win32') {
    const appData =
      env.APPDATA && path.win32.isAbsolute(env.APPDATA) ? env.APPDATA : path.win32.join(home, 'AppData', 'Roaming');
    return path.win32.join(appData, appName);
  }
  const xdg =
    env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share');
  return path.join(xdg, linuxName);
}

export function defaultDesktopDataDir(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  home: string = os.homedir(),
): string {
  return dirFor(APP_NAME, APP_DIR_NAME_LINUX, platform, env, home);
}

export function legacyDesktopDataDir(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  home: string = os.homedir(),
): string {
  return dirFor(LEGACY_APP_NAME, LEGACY_APP_DIR_NAME_LINUX, platform, env, home);
}

function hasData(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, DATA_MARKER_FILE)).isFile();
  } catch {
    return false;
  }
}

/**
 * Dossier par défaut effectif, en lecture seule (ne crée, ne renomme et ne supprime rien) :
 * l'ancien dossier s'il contient des données et que le nouveau n'en contient pas.
 */
export function resolveDefaultDesktopDataDir(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  home: string = os.homedir(),
): { dir: string; legacy: boolean } {
  const current = defaultDesktopDataDir(platform, env, home);
  const legacy = legacyDesktopDataDir(platform, env, home);
  if (!hasData(current) && hasData(legacy)) return { dir: legacy, legacy: true };
  return { dir: current, legacy: false };
}

export interface ResolvedDataDir {
  dir: string;
  /** Vrai si `DATABRIDGE_DATA_DIR` impose le dossier. */
  overridden: boolean;
  /** Vrai si le dossier de l'ancien nom de l'application est repris. */
  legacy: boolean;
}

/** Dossier effectif ; lève une erreur si `DATABRIDGE_DATA_DIR` n'est pas absolu. */
export function resolveDesktopDataDir(env: Env = process.env): ResolvedDataDir {
  const override = env.DATABRIDGE_DATA_DIR;
  if (override !== undefined && override !== '') {
    if (!path.isAbsolute(override)) throw new Error('DATABRIDGE_DATA_DIR doit être un chemin absolu.');
    return { dir: path.resolve(override), overridden: true, legacy: false };
  }
  return { ...resolveDefaultDesktopDataDir(process.platform, env), overridden: false };
}
