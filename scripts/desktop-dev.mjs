// `npm run desktop:dev` : serveur `next dev` (Node du système) + fenêtre Electron.
// - port : DATABRIDGE_PORT, sinon 4477 s'il est libre, sinon un port libre ;
// - Electron reçoit DATABRIDGE_DESKTOP_DEV_URL et ne lance pas de serveur lui-même ;
// - à la fermeture de la fenêtre, le serveur de développement reçoit SIGINT (arrêt propre,
//   cf. src/server/operations/cleanup.ts) ;
// - secret de session de lancement généré ici, transmis au serveur de développement
//   (DATABRIDGE_SESSION_SECRET + DATABRIDGE_DESKTOP=1 : pas de lien d'amorçage) et à Electron,
//   qui pose le cookie avant d'ouvrir la page (cf. src/server/security/sessionAuth.ts).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { spawnElectron } from './electron-bin.mjs';
import { DEFAULT_PORT, HOST } from './run-next.mjs';
import { ROOT } from './standalone.mjs';

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ host: HOST, port, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

function anyFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen({ host: HOST, port: 0, exclusive: true }, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function choosePort() {
  const raw = process.env.DATABRIDGE_PORT;
  if (raw) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0 || n > 65535) throw new Error(`Port invalide : ${raw}`);
    return n;
  }
  if (await portFree(DEFAULT_PORT)) return DEFAULT_PORT;
  console.warn(
    `[desktop:dev] Le port ${DEFAULT_PORT} est occupé. Si c'est DataBridge (même dossier de données), ` +
      'deux serveurs simultanés peuvent se gêner : arrêtez-le de préférence.',
  );
  return anyFreePort();
}

const port = await choosePort();
const url = `http://${HOST}:${port}`;
// Compilation du processus principal (rapide) avant le lancement.
const build = spawn(process.execPath, [path.join(ROOT, 'scripts', 'build-electron.mjs')], { stdio: 'inherit', shell: false });
const buildCode = await new Promise((resolve) => build.on('exit', (code) => resolve(code ?? 1)));
if (buildCode !== 0) process.exit(buildCode);

const sessionSecret = randomBytes(32).toString('base64url');
const dev = spawn(process.execPath, [path.join(ROOT, 'scripts', 'dev.mjs')], {
  stdio: 'inherit',
  env: { ...process.env, DATABRIDGE_PORT: String(port), DATABRIDGE_SESSION_SECRET: sessionSecret, DATABRIDGE_DESKTOP: '1' },
  shell: false,
  windowsHide: true,
});
const electron = spawnElectron(ROOT, { DATABRIDGE_DESKTOP_DEV_URL: url, DATABRIDGE_SESSION_SECRET: sessionSecret });

let exiting = false;
function stopAll(code) {
  if (exiting) return;
  exiting = true;
  if (electron.exitCode === null && electron.signalCode === null) electron.kill('SIGTERM');
  if (dev.exitCode === null && dev.signalCode === null) dev.kill('SIGINT');
  dev.once('exit', () => process.exit(code));
  if (dev.exitCode !== null || dev.signalCode !== null) process.exit(code);
}
electron.on('exit', (code) => stopAll(code ?? 0));
dev.on('exit', (code) => {
  if (!exiting) {
    console.error('[desktop:dev] Le serveur de développement s’est arrêté.');
    stopAll(code ?? 1);
  }
});
process.on('SIGINT', () => stopAll(130));
process.on('SIGTERM', () => stopAll(143));
