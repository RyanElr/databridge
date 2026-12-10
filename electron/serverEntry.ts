/**
 * Point d'entrée du `utilityProcess` Electron qui héberge le serveur Next autonome.
 *
 * - argv[2] : chemin absolu de `server.js` (fourni par le processus principal) ;
 * - message `{ type: 'shutdown' }` du processus principal : déclenche les gestionnaires
 *   SIGTERM installés par Next et par `src/server/operations/cleanup.ts` (annulation des
 *   opérations, arrêt des outils MongoDB, fermeture de SQLite, puis sortie du processus).
 *   Passer par un message plutôt que par un vrai signal fonctionne aussi sous Windows,
 *   où `kill()` met fin au processus sans nettoyage.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const serverScript = process.argv[2];
if (typeof serverScript !== 'string' || !path.isAbsolute(serverScript) || path.basename(serverScript) !== 'server.js') {
  console.error('[desktop] Point d’entrée du serveur invalide.');
  process.exit(2);
}

// Écoute limitée au bouclage (HOSTNAME imposé par le processus principal) : vérifié AVANT le
// chargement du serveur, qui écouterait sinon sur 0.0.0.0 (cf. scripts/standalone.mjs).
const listenHost = (process.env.HOSTNAME ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
if (!(listenHost === 'localhost' || listenHost === '::1' || /^127(?:\.\d{1,3}){3}$/.test(listenHost))) {
  console.error('[desktop] Démarrage du serveur local refusé : HOSTNAME n’est pas une adresse de bouclage.');
  process.exit(2);
}

let stopping = false;

function requestShutdown(): void {
  if (stopping) return;
  stopping = true;
  console.warn('[desktop] Arrêt demandé : arrêt propre du serveur local…');
  if (process.listenerCount('SIGTERM') === 0) {
    // Serveur pas encore initialisé : rien à nettoyer.
    process.exit(0);
  }
  process.emit('SIGTERM', 'SIGTERM');
}

process.parentPort?.on('message', (event: Electron.MessageEvent) => {
  const data = event.data as { type?: unknown } | null;
  if (data !== null && typeof data === 'object' && data.type === 'shutdown') requestShutdown();
});

try {
  await import(pathToFileURL(serverScript).href);
} catch (err) {
  console.error('[desktop] Échec du chargement du serveur local :', err instanceof Error ? err.message : String(err));
  process.exit(1);
}
