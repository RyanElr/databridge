// `npm run desktop` (après `npm run build` et `npm run build:electron`) : application de bureau
// Electron sur le build de production (serveur autonome lancé par Electron, cf. electron/main.ts).
import fs from 'node:fs';
import path from 'node:path';
import { spawnElectron } from './electron-bin.mjs';
import { prepareStandalone, ROOT } from './standalone.mjs';

if (!prepareStandalone()) {
  console.error('[desktop] Aucun build de production : lancez d’abord `npm run build`.');
  process.exit(1);
}
if (!fs.existsSync(path.join(ROOT, 'dist-electron', 'main.js'))) {
  console.error('[desktop] dist-electron/main.js absent : lancez d’abord `npm run build:electron`.');
  process.exit(1);
}

const child = spawnElectron(ROOT);
const forward = (signal) => {
  if (child.exitCode === null) child.kill(signal);
};
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));
child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
