// Configuration electron-builder de la CI pour une version SIGNÉE (Developer ID) et notarisée.
// Usage (workflow de release, macOS, secrets de signature présents) :
//   node scripts/ci-builder-config.mjs <fichier de sortie>
// Part de electron-builder.json et, pour macOS seulement :
// - retire `identity: "-"` (signature ad hoc) pour laisser electron-builder trouver le
//   certificat fourni par CSC_LINK / CSC_KEY_PASSWORD ;
// - active le runtime renforcé (exigé par la notarisation) et la notarisation
//   (APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID lus dans l'environnement par electron-builder).
// N'écrit et n'affiche aucun secret : seule la configuration est produite.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from './standalone.mjs';

export function signedConfig(base) {
  const config = structuredClone(base);
  delete config.$schema;
  const mac = { ...(config.mac ?? {}) };
  delete mac.identity;
  mac.hardenedRuntime = true;
  mac.gatekeeperAssess = false;
  mac.notarize = true;
  config.mac = mac;
  return config;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const out = process.argv[2];
  if (!out) {
    console.error('Usage : node scripts/ci-builder-config.mjs <fichier de sortie>');
    process.exit(2);
  }
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron-builder.json'), 'utf8'));
  fs.writeFileSync(path.resolve(ROOT, out), `${JSON.stringify(signedConfig(base), null, 2)}\n`);
  console.warn(`[release] Configuration signée écrite dans ${out}.`);
}
