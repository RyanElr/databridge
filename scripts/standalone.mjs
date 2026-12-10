// Serveur Next autonome (`output: 'standalone'`) : `next build` produit `.next/standalone/server.js`
// mais n'y copie ni `.next/static` ni `public` (cf. documentation Next « output: standalone »).
// Ce module les copie, pour `npm start` comme pour l'application de bureau Electron, et ajoute
// au `server.js` généré une garde qui refuse d'écouter hors bouclage (HOSTNAME absent ou vide).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STANDALONE_DIR = path.join(ROOT, '.next', 'standalone');
export const SERVER_SCRIPT = path.join(STANDALONE_DIR, 'server.js');

const COPIES = [
  { from: path.join(ROOT, '.next', 'static'), to: path.join(STANDALONE_DIR, '.next', 'static') },
  { from: path.join(ROOT, 'public'), to: path.join(STANDALONE_DIR, 'public') },
];

/**
 * Dossiers du projet que le traceur de Next peut recopier à tort dans `.next/standalone`
 * (motifs de chemins devinés, ex. tout ce qui contient « backups ») : jamais lus à l'exécution.
 */
const UNNEEDED = [
  'src',
  'tests',
  'docs',
  'release',
  'dist-electron',
  'build',
  '.tools',
  '.github',
  // Fichiers racine du dépôt, inutiles au serveur (le traceur peut les recopier).
  'AGENTS.md',
  'CLAUDE.md',
  'README.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'THIRD_PARTY_NOTICES.md',
  'package-lock.json',
  'electron-builder.json',
  'vitest.config.ts',
  'tsconfig.json',
  'tsconfig.tsbuildinfo',
  'eslint.config.mjs',
  'next.config.ts',
  'components.json',
  'postcss.config.mjs',
];

/**
 * Fichiers générés qui recopient la configuration de Next avec le chemin ABSOLU du dossier de
 * construction (`outputFileTracingRoot`, `repoRoot`, `turbopack.root`, `appDir`) : ce chemin
 * (dossier personnel du poste ou du runner de CI) n'a pas à être diffusé. Il est remplacé par
 * `"."`, qui désigne le dossier du serveur autonome (`server.js` fait `process.chdir(__dirname)`).
 */
const ABSOLUTE_ROOT_FILES = [SERVER_SCRIPT, path.join(STANDALONE_DIR, '.next', 'required-server-files.json')];

/** Remplace le chemin absolu de construction dans les fichiers générés (idempotent). Renvoie le nombre de fichiers modifiés. */
export function neutralizeBuildRoot(root = ROOT, files = ABSOLUTE_ROOT_FILES) {
  const needle = JSON.stringify(root);
  let changed = 0;
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const src = fs.readFileSync(file, 'utf8');
    if (!src.includes(needle)) continue;
    fs.writeFileSync(file, src.split(needle).join(JSON.stringify('.')));
    changed++;
  }
  return changed;
}

const GUARD_MARKER = '// databridge:loopback-guard';
const HOSTNAME_ANCHOR = "const hostname = process.env.HOSTNAME || '0.0.0.0'";
/**
 * Garde d'écoute ajoutée AVANT `startServer` dans le `server.js` généré : sans elle, Next écoute
 * sur 0.0.0.0 quand HOSTNAME est absent ou vide, et le contrôle de `instrumentation.ts`
 * (src/server/operations/cleanup.ts) n'intervient qu'APRÈS l'ouverture du port.
 * Même règle que `isLoopbackHostname` (src/server/http/localOrigin.ts).
 */
const GUARD = `${GUARD_MARKER}
{
  const raw = typeof process.env.HOSTNAME === 'string' ? process.env.HOSTNAME.trim() : '';
  const h = raw.toLowerCase().replace(/^\\[|\\]$/g, '');
  if (!(h === 'localhost' || h === '::1' || /^127(?:\\.\\d{1,3}){3}$/.test(h))) {
    console.error(raw === ''
      ? '[databridge] Démarrage refusé : HOSTNAME n\\'est pas défini, le serveur écouterait donc sur toutes les interfaces réseau (0.0.0.0). Définir HOSTNAME=127.0.0.1 (npm start et l\\'application de bureau le font automatiquement).'
      : \`[databridge] Démarrage refusé : HOSTNAME="\${raw}" n\\'est pas une adresse de bouclage. DataBridge doit écouter sur 127.0.0.1, localhost ou ::1.\`);
    process.exit(1);
  }
}
`;

/**
 * Ajoute la garde d'écoute au `server.js` généré (idempotent). Échoue si le fichier n'a plus
 * la forme attendue (version de Next différente) : jamais de serveur sans garde.
 */
export function patchServerScript(file = SERVER_SCRIPT) {
  const src = fs.readFileSync(file, 'utf8');
  if (src.includes(GUARD_MARKER)) return false;
  if (!src.includes(HOSTNAME_ANCHOR)) {
    throw new Error(`[databridge] ${file} : point d'insertion de la garde HOSTNAME introuvable (format de Next modifié ?).`);
  }
  fs.writeFileSync(file, src.replace(HOSTNAME_ANCHOR, `${GUARD}${HOSTNAME_ANCHOR}`));
  return true;
}

/**
 * Copie les fichiers statiques dans le serveur autonome.
 * @param {{ force?: boolean }} [opts] force : remplace une copie existante (après un build).
 * @returns {boolean} faux si le serveur autonome est absent (build à faire).
 */
export function prepareStandalone(opts = {}) {
  if (!fs.existsSync(SERVER_SCRIPT)) return false;
  patchServerScript();
  neutralizeBuildRoot();
  if (opts.force) {
    for (const name of UNNEEDED) fs.rmSync(path.join(STANDALONE_DIR, name), { recursive: true, force: true });
  }
  for (const { from, to } of COPIES) {
    if (!fs.existsSync(from)) continue;
    if (fs.existsSync(to)) {
      if (!opts.force) continue;
      fs.rmSync(to, { recursive: true, force: true });
    }
    fs.cpSync(from, to, { recursive: true });
  }
  return true;
}
