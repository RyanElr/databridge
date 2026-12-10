// Lancement du binaire Electron du projet (multiplateforme, sans shell).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

/** Chemin de l'exécutable Electron installé dans node_modules (téléchargé au premier appel). */
export function electronPath() {
  const require = createRequire(import.meta.url);
  return require('electron');
}

/**
 * Lance Electron sur le dossier du projet.
 * @param {string} appDir
 * @param {Record<string, string>} [extraEnv]
 */
export function spawnElectron(appDir, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  // Electron doit démarrer en mode application, jamais en mode « Node ».
  delete env.ELECTRON_RUN_AS_NODE;
  return spawn(electronPath(), [appDir], { stdio: 'inherit', env, shell: false, windowsHide: false });
}
