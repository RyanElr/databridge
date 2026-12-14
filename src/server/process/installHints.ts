/**
 * Instructions d'installation des MongoDB Database Tools (mongodump / mongorestore),
 * affichées quand `toolLocator` ne trouve pas d'outils utilisables (cf. ARCHITECTURE F).
 */

export type HintPlatform = 'macos' | 'windows' | 'linux';

export interface InstallHint {
  platform: HintPlatform;
  /** Titre court, en français. */
  title: string;
  /** Étapes à suivre, dans l'ordre. Les commandes sont à copier telles quelles. */
  steps: string[];
  /** Commandes seules (pour un bouton « copier »). */
  commands: string[];
  /** Page officielle de téléchargement. */
  url: string;
}

export const TOOLS_DOWNLOAD_URL = 'https://www.mongodb.com/try/download/database-tools';

/** Plateforme d'affichage à partir de `process.platform`. */
export function hintPlatform(platform: NodeJS.Platform = process.platform): HintPlatform {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

const HINTS: Readonly<Record<HintPlatform, InstallHint>> = Object.freeze({
  macos: {
    platform: 'macos',
    title: 'Installer les outils MongoDB sous macOS',
    commands: [],
    steps: [
      'Télécharger l’archive macOS (.zip) des MongoDB Database Tools depuis la page officielle, en choisissant arm64 (Apple Silicon) ou x86_64 (Intel).',
      'Décompresser l’archive : elle contient un dossier bin avec mongodump et mongorestore.',
      'Indiquer ce dossier bin dans Réglages > Dossier des outils MongoDB, puis relancer la détection.',
      'Autre possibilité, avec Homebrew : brew tap mongodb/brew && brew install mongodb-database-tools. Homebrew peut exiger une version récente de Xcode ; l’archive officielle n’en a pas besoin.',
    ],
    url: TOOLS_DOWNLOAD_URL,
  },
  windows: {
    platform: 'windows',
    title: 'Installer les outils MongoDB sous Windows',
    commands: ['winget install MongoDB.DatabaseTools'],
    steps: [
      'Ouvrir PowerShell.',
      'Exécuter : winget install MongoDB.DatabaseTools',
      'Ou télécharger l’installeur MSI officiel depuis la page MongoDB Database Tools.',
      'Dossier habituel : C:\\Program Files\\MongoDB\\Tools\\100\\bin (à indiquer si besoin dans Réglages > Dossier des outils MongoDB).',
    ],
    url: TOOLS_DOWNLOAD_URL,
  },
  linux: {
    platform: 'linux',
    title: 'Installer les outils MongoDB sous Linux',
    commands: [],
    steps: [
      'Télécharger le paquet mongodb-database-tools (.deb pour Debian/Ubuntu, .rpm pour RHEL/Fedora) depuis la page officielle.',
      'Installer : sudo apt install ./mongodb-database-tools-*.deb  ou  sudo dnf install ./mongodb-database-tools-*.rpm',
      'Vérifier : mongodump --version (version 100.9 ou ultérieure).',
    ],
    url: TOOLS_DOWNLOAD_URL,
  },
});

/** Instructions pour la plateforme donnée (par défaut : celle du serveur). */
export function installHints(platform: NodeJS.Platform = process.platform): InstallHint {
  const hint = HINTS[hintPlatform(platform)];
  return { ...hint, steps: [...hint.steps], commands: [...hint.commands] };
}
