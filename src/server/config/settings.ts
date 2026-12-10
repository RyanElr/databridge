import path from 'node:path';
import { z } from 'zod';
import '../validation/zodLocale';
import { forbiddenFolderReason } from '../security/fsPerms';
import { getDataPaths, type Env } from './paths';

/**
 * Réglages persistés dans la table `settings` (clé -> JSON).
 * Clés : toolsDir, maxConcurrentWrites, maxConcurrentReads, backupDir,
 * deepCompareSampleLimit, readPreference.
 */

const absolutePath = z
  .string()
  .min(1)
  .max(4096)
   
  .refine((v) => !/[\u0000-\u001f]/.test(v), 'Chemin invalide.')
  .refine((v) => path.isAbsolute(v), 'Un chemin absolu est attendu.');

export const settingsSchema = z
  .object({
    /** Dossier contenant mongodump / mongorestore ; `null` : recherche automatique. */
    toolsDir: absolutePath.nullable(),
    maxConcurrentWrites: z.number().int().min(1).max(4),
    maxConcurrentReads: z.number().int().min(1).max(8),
    /** `null` : `<dataDir>/backups`. Jamais la racine, le dossier personnel ni un dossier système. */
    backupDir: absolutePath
      .superRefine((v, ctx) => {
        const reason = forbiddenFolderReason(v);
        if (reason) ctx.addIssue({ code: 'custom', message: reason });
      })
      .nullable(),
    deepCompareSampleLimit: z.number().int().min(0).max(100_000),
    readPreference: z.enum(['primary', 'primaryPreferred', 'secondary', 'secondaryPreferred', 'nearest']),
  })
  .strict();

export type Settings = z.infer<typeof settingsSchema>;
export type SettingKey = keyof Settings;

/** PUT /api/settings : mise à jour partielle. */
export const settingsPatchSchema = settingsSchema.partial().strict();
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  toolsDir: null,
  maxConcurrentWrites: 1,
  maxConcurrentReads: 2,
  backupDir: null,
  deepCompareSampleLimit: 1000,
  readPreference: 'primary',
});

export const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as SettingKey[];

/** Stockage minimal attendu (implémenté par `history/repositories/settings.ts`). */
export interface SettingsStore {
  getAll(): Record<string, unknown>;
  setMany(values: Record<string, unknown>): void;
}

/**
 * Lit les réglages : chaque valeur stockée invalide (ou inconnue) est ignorée
 * au profit de la valeur par défaut, sans jamais faire échouer le démarrage.
 */
export function loadSettings(store: SettingsStore): Settings {
  const stored = store.getAll();
  const result: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const key of SETTING_KEYS) {
    if (!(key in stored)) continue;
    const field = settingsSchema.shape[key];
    const parsed = field.safeParse(stored[key]);
    if (parsed.success) result[key] = parsed.data;
  }
  return settingsSchema.parse(result);
}

/** Valide puis enregistre une mise à jour partielle ; renvoie les réglages complets. */
export function saveSettings(store: SettingsStore, patch: unknown): Settings {
  const valid = settingsPatchSchema.parse(patch);
  const current = loadSettings(store);
  const next = settingsSchema.parse({ ...current, ...valid });
  store.setMany(valid as Record<string, unknown>);
  return next;
}

/** Dossier des sauvegardes effectif. */
export function resolveBackupDir(settings: Settings, env: Env = process.env): string {
  return settings.backupDir ?? getDataPaths(env).backupsDir;
}
