// Contrôle avant publication : aucun chemin de dossier personnel ni du dossier de construction
// ne doit rester dans le contenu de l'application empaquetée (app.asar, serveur autonome).
// Usage : node scripts/check-artifact-paths.mjs [dossier]   (défaut : release)
// Analyse les dossiers d'application décompressés laissés par electron-builder :
//   <dossier>/**/<Nom>.app/Contents/Resources (macOS), <dossier>/*-unpacked/resources (Windows, Linux),
// ou, à défaut de ceux-ci, le dossier donné lui-même (ex. .next/standalone).
// Code de sortie 1 si un chemin interdit est trouvé, 2 si rien n'a été analysé.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Exemples de chemins présents dans des dépendances tierces (documentation, tests), sans lien avec la construction. */
const ALLOWED_HOME_NAMES = new Set(['foo', 'bar', 'user', 'username', 'me', 'name', 'you', 'example', 'runner', 'runneradmin']);
const HOME_RE = /(?:\/Users\/|\/home\/|[A-Za-z]:\\{1,2}Users\\{1,2})([A-Za-z0-9._-]+)/g;
const MAX_BYTES = 64 * 1024 * 1024;

/**
 * Chaînes interdites : le dossier de construction (`GITHUB_WORKSPACE` en CI) et, hors CI, le
 * dossier personnel. En CI, le dossier personnel du runner (`/Users/runner`…) n'est pas visé :
 * des binaires tiers construits sur des runners GitHub le contiennent légitimement.
 */
export function forbiddenNeedles(env = process.env) {
  const needles = new Set();
  const keys = env.CI ? ['GITHUB_WORKSPACE'] : ['GITHUB_WORKSPACE', 'HOME', 'USERPROFILE'];
  for (const key of keys) {
    const v = env[key];
    if (!v || v.length < 4) continue;
    needles.add(v);
    if (v.includes('\\')) {
      needles.add(v.replaceAll('\\', '\\\\'));
      needles.add(v.replaceAll('\\', '/'));
    }
  }
  return [...needles];
}

/** Problèmes trouvés dans un contenu (texte ou binaire lu en latin1). */
export function findProblems(content, needles) {
  const problems = [];
  for (const n of needles) if (content.includes(n)) problems.push(`chemin de construction « ${n} »`);
  for (const m of content.matchAll(HOME_RE)) {
    if (!ALLOWED_HOME_NAMES.has(m[1].toLowerCase())) problems.push(`dossier personnel « ${m[0]} »`);
  }
  return [...new Set(problems)];
}

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

export function scanRoots(base) {
  const roots = [];
  const visit = (dir, depth) => {
    if (depth > 3) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const p = path.join(dir, e.name);
      if (e.name.endsWith('.app')) roots.push(path.join(p, 'Contents', 'Resources'));
      else if (e.name.endsWith('-unpacked')) roots.push(path.join(p, 'resources'));
      else visit(p, depth + 1);
    }
  };
  visit(base, 0);
  return roots.filter((r) => fs.existsSync(r));
}

export function checkArtifacts(base, env = process.env) {
  const needles = forbiddenNeedles(env);
  const roots = scanRoots(base);
  if (roots.length === 0) roots.push(base);
  const findings = [];
  let files = 0;
  for (const root of roots) {
    for (const file of walk(root)) {
      const st = fs.statSync(file);
      if (st.size > MAX_BYTES) continue;
      files++;
      const problems = findProblems(fs.readFileSync(file).toString('latin1'), needles);
      if (problems.length > 0) findings.push({ file: path.relative(base, file), problems });
    }
  }
  return { roots, files, findings };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const base = path.resolve(process.argv[2] ?? 'release');
  if (!fs.existsSync(base)) {
    console.error(`[check] Dossier introuvable : ${base}`);
    process.exit(2);
  }
  const { roots, files, findings } = checkArtifacts(base);
  if (files === 0) {
    console.error('[check] Aucun fichier analysé : contrôle impossible.');
    process.exit(2);
  }
  console.warn(`[check] ${files} fichiers analysés dans ${roots.length} dossier(s).`);
  if (findings.length > 0) {
    for (const f of findings) console.error(`[check] ${f.file} : ${f.problems.join(', ')}`);
    console.error(`[check] ÉCHEC : ${findings.length} fichier(s) contiennent un chemin de construction ou de dossier personnel.`);
    process.exit(1);
  }
  console.warn('[check] Aucun chemin de construction ni de dossier personnel trouvé.');
}
