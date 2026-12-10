import fs from 'node:fs';
import { DEFAULT_SETTINGS, resolveBackupDir, saveSettings, settingsPatchSchema, type Settings } from '@/server/config/settings';
import { ApiError } from '@/server/http/apiErrors';
import { withGuard } from '@/server/http/guard';
import { existingFolderProblem, syncedFolderWarning } from '@/server/security/fsPerms';
import { invalidateToolsCache } from '@/server/process/toolsCache';
import { ok } from '@/server/http/respond';
import { getRuntime } from '@/server/runtime';
import type { PathStatus, SettingsPayload } from '@/lib/system';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function pathStatus(p: string): PathStatus {
  try {
    const st = fs.statSync(p);
    return { path: p, exists: true, isDirectory: st.isDirectory() };
  } catch {
    return { path: p, exists: false, isDirectory: false };
  }
}

/** Dossier des sauvegardes : état, dossier existant refusé, dossier synchronisé (avertissements). */
function backupDirStatus(p: string): PathStatus {
  const status = pathStatus(p);
  const warnings: string[] = [];
  if (status.exists && status.isDirectory) {
    const problem = existingFolderProblem(p);
    if (problem) warnings.push(`Les sauvegardes seront refusées dans ce dossier : ${problem}`);
  }
  const synced = syncedFolderWarning(p);
  if (synced) warnings.push(synced);
  return warnings.length > 0 ? { ...status, warnings } : status;
}

function payload(settings: Settings): SettingsPayload {
  return {
    settings,
    defaults: { ...DEFAULT_SETTINGS },
    effective: {
      backupDir: backupDirStatus(resolveBackupDir(settings)),
      toolsDir: settings.toolsDir ? pathStatus(settings.toolsDir) : null,
    },
  };
}

/** GET /api/settings : réglages courants, valeurs par défaut et état des dossiers. */
export const GET = withGuard({ requireTokenOnGet: true }, () => ok(payload(getRuntime().settings())));

/** PUT /api/settings : mise à jour partielle validée (`settingsPatchSchema`). Aucun dossier n'est créé ici. */
export const PUT = withGuard({ body: settingsPatchSchema }, ({ body }) => {
  // Dossier existant choisi : refusé s'il appartient à un autre utilisateur ou s'il est
  // accessible à d'autres (il n'est jamais modifié par l'application).
  if (typeof body.backupDir === 'string' && fs.existsSync(body.backupDir)) {
    const problem = existingFolderProblem(body.backupDir);
    if (problem) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'Données invalides.', [{ path: 'backupDir', message: problem }]);
    }
  }
  const before = getRuntime().settings().toolsDir;
  const next = saveSettings(getRuntime().history().settings, body);
  // Dossier des outils modifié : la détection en cache n'est plus valable.
  if (next.toolsDir !== before) invalidateToolsCache();
  return ok(payload(next));
});
