/**
 * Contrats des routes `GET /api/system/tools` et `GET/PUT /api/settings`,
 * partagés entre les handlers et l'interface (types uniquement, aucun code serveur).
 */
import type { Settings } from '@/server/config/settings';

export type ToolName = 'mongodump' | 'mongorestore';
export const TOOL_NAMES: readonly ToolName[] = ['mongodump', 'mongorestore'];

/**
 * - `found` : exécutable trouvé et validé par `--version` ;
 * - `outdated` : trouvé mais version inférieure au minimum ;
 * - `missing` : introuvable dans tous les emplacements parcourus ;
 * - `error` : trouvé mais `--version` a échoué ;
 * - `unknown` : détection non disponible (jamais de résultat inventé).
 */
export type ToolStatus = 'found' | 'outdated' | 'missing' | 'error' | 'unknown';

export interface ToolDetection {
  name: ToolName;
  status: ToolStatus;
  /** Chemin absolu de l'exécutable retenu. */
  path: string | null;
  version: string | null;
  /** Emplacement qui a fourni l'outil (réglage, variable d'environnement, PATH…). */
  source: string | null;
  message: string | null;
}

export type OsFamily = 'macos' | 'windows' | 'linux';

export interface InstallHint {
  os: OsFamily;
  label: string;
  /** Commandes à copier (aucune n'est exécutée par l'application). */
  commands: string[];
  notes: string[];
  /** Page officielle de téléchargement (affichée, jamais chargée par l'application). */
  url?: string;
}

export interface ToolsPayload {
  /** `available` : détection réelle effectuée ; `unavailable` : détection impossible (aucun résultat inventé). */
  detection: 'available' | 'unavailable';
  platform: OsFamily | 'other';
  minVersion: string;
  /** Réglage `toolsDir` courant (`null` : recherche automatique). */
  toolsDir: string | null;
  tools: ToolDetection[];
  /** Dossiers parcourus, dans l'ordre de recherche. */
  searched: { dir: string; source: string }[];
  installHints: InstallHint[];
  checkedAt: string;
}

export interface PathStatus {
  path: string;
  exists: boolean;
  isDirectory: boolean;
  /**
   * Problèmes ou avertissements (anglais) : dossier existant refusé (autre propriétaire,
   * accessible à d'autres), dossier synchronisé (iCloud, Dropbox, OneDrive, Google Drive).
   */
  warnings?: string[];
}

export interface SettingsPayload {
  settings: Settings;
  defaults: Settings;
  effective: {
    /** Dossier des sauvegardes réellement utilisé. */
    backupDir: PathStatus;
    toolsDir: PathStatus | null;
  };
}

export type { Settings };
