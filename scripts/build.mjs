// `npm run build` : compilation de production (télémétrie désactivée, cf. run-next.mjs), puis
// préparation du serveur autonome `.next/standalone` (fichiers statiques copiés, cf. standalone.mjs).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolvePort, serverEnv } from './run-next.mjs';
import { prepareStandalone } from './standalone.mjs';

const require = createRequire(import.meta.url);
const nextBin = require.resolve('next/dist/bin/next');
const child = spawn(process.execPath, [nextBin, 'build', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: serverEnv(resolvePort(process.env)),
  shell: false,
  windowsHide: true,
});
const forward = (signal) => {
  if (!child.killed) child.kill(signal);
};
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else if (code !== 0) process.exit(code ?? 1);
  else if (!prepareStandalone({ force: true })) {
    console.error('[databridge] .next/standalone/server.js est absent : vérifiez `output: \'standalone\'` dans next.config.ts.');
    process.exit(1);
  }
});
