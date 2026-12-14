import { installHints, type HintPlatform } from '@/server/process/installHints';
import {
  MIN_TOOLS_VERSION,
  TOOL_NAMES,
  type CandidateOrigin,
  type ToolProblem,
  type ToolsStatus,
} from '@/server/process/toolLocator';
import { getToolsStatus } from '@/server/process/toolsCache';
import type { InstallHint, OsFamily, ToolDetection, ToolsPayload } from '@/lib/system';

/**
 * Adaptateur UNIQUE entre la route `GET /api/system/tools` et la détection réelle
 * (`server/process/toolLocator.ts`, `server/process/installHints.ts`).
 * Il convertit leurs résultats vers le contrat de l'interface (`ToolsPayload`, textes en anglais)
 * sans rien inventer : un outil non validé par `--version` n'est jamais présenté comme trouvé.
 */

export { MIN_TOOLS_VERSION };

export function currentPlatform(platform: NodeJS.Platform = process.platform): OsFamily | 'other' {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') return 'linux';
  return 'other';
}

const ORIGIN_LABEL: Record<CandidateOrigin, string> = {
  settings: 'Réglage « Dossier des outils MongoDB »',
  env: 'DATABRIDGE_TOOLS_DIR',
  path: 'PATH',
  default: 'Dossier d’installation standard',
};

const PROBLEM_MESSAGE: Record<ToolProblem['code'], (name: string) => string> = {
  NOT_FOUND: (name) => `${name} est introuvable dans les dossiers parcourus.`,
  VERSION_TOO_OLD: (name) => `${name} est trop ancien : la version ${MIN_TOOLS_VERSION} ou ultérieure est requise.`,
  VERSION_UNREADABLE: (name) => `${name} a été trouvé mais n’a pas répondu correctement à --version.`,
};

export function toDetections(status: ToolsStatus): ToolDetection[] {
  return TOOL_NAMES.map((name): ToolDetection => {
    const info = status[name];
    if (info) {
      return { name, status: 'found', path: info.path, version: info.version, source: ORIGIN_LABEL[info.origin], message: null };
    }
    const problem = status.problems.find((p) => p.name === name);
    if (!problem) {
      return { name, status: 'unknown', path: null, version: null, source: null, message: 'Aucun résultat de détection.' };
    }
    return {
      name,
      status: problem.code === 'NOT_FOUND' ? 'missing' : problem.code === 'VERSION_TOO_OLD' ? 'outdated' : 'error',
      // Chemin du premier candidat rejeté (diagnostic), jamais présenté comme utilisable.
      path: problem.rejected[0]?.path ?? null,
      version: null,
      source: null,
      message: PROBLEM_MESSAGE[problem.code](name),
    };
  });
}

const HINT_META: Record<HintPlatform, { node: NodeJS.Platform; label: string; notes: string[] }> = {
  macos: {
    node: 'darwin',
    label: 'macOS',
    notes: [
      'Télécharger l’archive macOS (.zip) depuis la page officielle, en arm64 (Apple Silicon) ou x86_64 (Intel), puis la décompresser.',
      'Indiquer ci-dessus le dossier bin de l’archive (il contient mongodump et mongorestore), puis relancer la détection.',
      'Autre possibilité, avec Homebrew : brew tap mongodb/brew && brew install mongodb-database-tools. Homebrew peut exiger une version récente de Xcode ; l’archive officielle n’en a pas besoin.',
    ],
  },
  windows: {
    node: 'win32',
    label: 'Windows',
    notes: [
      'Autre possibilité : l’installeur MSI officiel de MongoDB Database Tools.',
      'Dossier habituel : C:\\Program Files\\MongoDB\\Tools\\100\\bin (à indiquer ci-dessus si besoin).',
    ],
  },
  linux: {
    node: 'linux',
    label: 'Linux',
    notes: [
      'Télécharger le paquet mongodb-database-tools (.deb pour Debian/Ubuntu, .rpm pour RHEL/Fedora) depuis la page officielle.',
      'L’installer avec : sudo apt install ./mongodb-database-tools-*.deb  ou  sudo dnf install ./mongodb-database-tools-*.rpm',
      'Vérifier ensuite avec : mongodump --version',
    ],
  },
};

/** Instructions des trois systèmes, celui de cet ordinateur en premier. */
export function allInstallHints(platform: OsFamily | 'other'): InstallHint[] {
  const order: HintPlatform[] = ['macos', 'windows', 'linux'];
  return order
    .map((os): InstallHint => {
      const meta = HINT_META[os];
      const source = installHints(meta.node);
      return { os, label: meta.label, commands: source.commands, notes: meta.notes, url: source.url };
    })
    .sort((a, b) => Number(b.os === platform) - Number(a.os === platform));
}

/** Détection réelle (lance `<outil> --version`, sans shell). */
export async function detectTools(
  toolsDir: string | null,
  opts: { refresh?: boolean } = {},
): Promise<Pick<ToolsPayload, 'detection' | 'tools' | 'searched'>> {
  // Cache court (cf. toolsCache.ts) ; `refresh` force une nouvelle détection.
  const status = await getToolsStatus({ toolsDir, refresh: opts.refresh === true });
  return {
    detection: 'available',
    tools: toDetections(status),
    searched: status.searched.map((c) => ({ dir: c.dir, source: ORIGIN_LABEL[c.origin] })),
  };
}
