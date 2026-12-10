// `npm start` : serveur de production (après `npm run build`) sur http://127.0.0.1:4477.
// `output: 'standalone'` (next.config.ts) : `next start` n'est pas utilisable, on lance
// `.next/standalone/server.js`, qui lit HOSTNAME et PORT dans l'environnement (cf. run-next.mjs).
import { resolvePort, serverEnv, spawnForwarding } from './run-next.mjs';
import { prepareStandalone, SERVER_SCRIPT } from './standalone.mjs';

if (!prepareStandalone()) {
  console.error('[databridge] Aucun build de production : lancez d’abord `npm run build`.');
  process.exit(1);
}
spawnForwarding([SERVER_SCRIPT], serverEnv(resolvePort(process.env), { NODE_ENV: 'production' }));
