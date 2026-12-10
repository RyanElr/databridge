// Crochet `afterPack` d'electron-builder : copie le serveur Next autonome (`.next/standalone`,
// préparé par `npm run build`) dans `<Resources>/server` de l'application empaquetée.
// `extraResources` n'est pas utilisable : electron-builder y écarte toujours les dossiers
// `node_modules`, indispensables au serveur (mongodb, @napi-rs/keyring et son binaire natif).
// Les liens symboliques relatifs créés par Next (`.next/node_modules/<paquet>-<hash>`) sont conservés.
import fs from 'node:fs';
import path from 'node:path';
import { SERVER_SCRIPT, STANDALONE_DIR } from './standalone.mjs';

// Énumération `Arch` d'electron-builder.
const ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };
const PLATFORMS = { darwin: 'darwin', mas: 'darwin', win32: 'win32', linux: 'linux' };

export default async function afterPack(context) {
  if (!fs.existsSync(SERVER_SCRIPT)) {
    throw new Error('.next/standalone/server.js absent : lancez `npm run build` avant electron-builder.');
  }
  // Les modules natifs du serveur sont ceux installés pour la machine de build : pas d'empaquetage croisé.
  const arch = ARCH_NAMES[context.arch] ?? String(context.arch);
  const platform = PLATFORMS[context.electronPlatformName] ?? context.electronPlatformName;
  if (arch !== process.arch || platform !== process.platform) {
    throw new Error(
      `Empaquetage croisé non pris en charge (${platform}/${arch} depuis ${process.platform}/${process.arch}) : ` +
        'les modules natifs du serveur (keyring, sharp) correspondent à la machine de build.',
    );
  }
  const resources = context.packager.getResourcesDir(context.appOutDir);
  const target = path.join(resources, 'server');
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(STANDALONE_DIR, target, { recursive: true, verbatimSymlinks: true });
  console.warn(`[dist] Serveur autonome copié dans ${path.relative(process.cwd(), target)}`);
}
