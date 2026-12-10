import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Env } from '../config/paths';
import { redact } from '../security/redact';
import { installHints, type InstallHint } from './installHints';
import { minimalToolEnv } from './runner';

/**
 * Recherche de mongodump / mongorestore (cf. ARCHITECTURE F), dans l'ordre :
 * 1. réglage `toolsDir` ;
 * 2. variable `DATABRIDGE_TOOLS_DIR` ;
 * 3. chaque entrée ABSOLUE de PATH, parcourue en Node (jamais `which`, jamais de shell),
 *    SAUF les entrées contenant un segment `node_modules` (npm y ajoute `node_modules/.bin`)
 *    ou situées dans le dossier de l'application (un binaire déposé dans le projet ne doit pas
 *    être pris pour mongodump) ; seuls 1 et 2 peuvent désigner un tel dossier ;
 * 4. dossiers usuels : `/opt/homebrew/bin`, `/usr/local/bin` (macOS), `/usr/bin`,
 *    `/usr/local/bin` (Linux), `C:\Program Files\MongoDB\Tools\100\bin` (Windows).
 * Sous Windows, le nom recherché porte le suffixe `.exe`.
 * Un candidat n'est retenu que s'il est un fichier ordinaire exécutable (après résolution des
 * liens), appartenant à l'utilisateur courant ou à root, non modifiable par le groupe ni par
 * les autres (fichier ET dossier qui le contient), et si `<outil> --version` répond avec une
 * version ≥ 100.9.
 *
 * Aucun état de module : le résultat doit être mis en cache par l'appelant (runtime).
 */

export type ToolName = 'mongodump' | 'mongorestore';
export const TOOL_NAMES: readonly ToolName[] = ['mongodump', 'mongorestore'] as const;

export const MIN_TOOLS_VERSION = '100.9.0';
export const VERSION_TIMEOUT_MS = 10_000;

export type CandidateOrigin = 'settings' | 'env' | 'path' | 'default';

export interface CandidateDir {
  dir: string;
  origin: CandidateOrigin;
}

export interface ToolInfo {
  name: ToolName;
  /** Chemin absolu de l'exécutable. */
  path: string;
  version: string;
  origin: CandidateOrigin;
}

export type ToolProblemCode = 'NOT_FOUND' | 'VERSION_TOO_OLD' | 'VERSION_UNREADABLE';

export interface ToolProblem {
  name: ToolName;
  code: ToolProblemCode;
  /** Message en anglais, sans secret. */
  message: string;
  /** Candidats rejetés (chemin et raison), pour le diagnostic. */
  rejected: { path: string; reason: string }[];
}

export interface ToolsStatus {
  ok: boolean;
  mongodump: ToolInfo | null;
  mongorestore: ToolInfo | null;
  problems: ToolProblem[];
  /** Dossiers parcourus, dans l'ordre. */
  searched: CandidateDir[];
  minVersion: string;
  hints: InstallHint;
}

export interface LocateOptions {
  /** Réglage `toolsDir` (`null` : recherche automatique). */
  toolsDir?: string | null;
  env?: Env;
  platform?: NodeJS.Platform;
  /** Injection pour les tests : lance `<exe> --version` et renvoie la sortie. */
  runVersion?: (exe: string) => Promise<string>;
  /** Injection pour les tests : vrai si `p` est un fichier exécutable. */
  isExecutable?: (p: string) => Promise<boolean>;
  /**
   * Dossier de l'application (entrées de PATH ignorées dessous). Par défaut :
   * `DATABRIDGE_APP_DIR`, sinon le dossier courant (remonté au-dessus de `.next/` s'il y est).
   */
  appDir?: string | null;
}

function pathApi(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Lecture de PATH (sous Windows la clé peut s'appeler `Path`). */
function readPathVar(env: Env, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return env.PATH ?? '';
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  return key ? (env[key] ?? '') : '';
}

function defaultDirs(platform: NodeJS.Platform, env: Env): string[] {
  if (platform === 'darwin') return ['/opt/homebrew/bin', '/usr/local/bin'];
  if (platform === 'win32') {
    const dirs = ['C:\\Program Files\\MongoDB\\Tools\\100\\bin'];
    const pf = env.ProgramFiles ?? env.PROGRAMFILES;
    if (pf && path.win32.isAbsolute(pf)) dirs.push(path.win32.join(pf, 'MongoDB', 'Tools', '100', 'bin'));
    return dirs;
  }
  return ['/usr/bin', '/usr/local/bin'];
}

/** Dossier de l'application : `DATABRIDGE_APP_DIR`, sinon le dossier courant, sans `.next/…`. */
export function defaultAppDir(env: Env = process.env, cwd: string = process.cwd(), platform: NodeJS.Platform = process.platform): string | null {
  const p = pathApi(platform);
  const fromEnv = env.DATABRIDGE_APP_DIR;
  if (typeof fromEnv === 'string' && fromEnv !== '' && p.isAbsolute(fromEnv)) return p.normalize(fromEnv);
  if (!p.isAbsolute(cwd)) return null;
  const norm = p.normalize(cwd);
  const marker = `${p.sep}.next${p.sep}`;
  const i = `${norm}${p.sep}`.indexOf(marker);
  return i === -1 ? norm : norm.slice(0, i) || p.sep;
}

/** Vrai si `dir` est `root` ou se trouve dessous. */
function isInside(dir: string, root: string, platform: NodeJS.Platform): boolean {
  const p = pathApi(platform);
  const a = platform === 'win32' ? dir.toLowerCase() : dir;
  const b = platform === 'win32' ? root.toLowerCase() : root;
  if (b === p.sep) return false; // un dossier d'application à la racine n'exclurait rien d'utile
  const rel = p.relative(b, a);
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

/** Raison d'écarter une entrée de PATH (ou un dossier usuel), `null` si elle est acceptable. */
export function unsafePathEntryReason(dir: string, appDir: string | null, platform: NodeJS.Platform = process.platform): string | null {
  const p = pathApi(platform);
  const segments = dir.split(/[\\/]+/).map((x) => (platform === 'win32' ? x.toLowerCase() : x));
  if (segments.includes('node_modules')) return 'Entrée du PATH située dans node_modules ignorée.';
  if (appDir !== null && isInside(p.normalize(dir), appDir, platform)) return 'Entrée du PATH située dans le dossier de l’application ignorée.';
  return null;
}

/**
 * Liste ordonnée et sans doublon des dossiers à parcourir. Les chemins relatifs sont ignorés,
 * ainsi que les entrées de PATH dans `node_modules` ou dans le dossier de l'application.
 */
export function candidateDirs(opts: LocateOptions = {}): CandidateDir[] {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const p = pathApi(platform);
  const appDir = opts.appDir !== undefined ? opts.appDir : defaultAppDir(env, process.cwd(), platform);
  const out: CandidateDir[] = [];
  const seen = new Set<string>();
  const add = (dir: string | null | undefined, origin: CandidateOrigin) => {
    if (typeof dir !== 'string') return;
    const trimmed = platform === 'win32' ? dir.trim().replace(/^"(.*)"$/, '$1') : dir;
    // Une entrée relative (`.`, vide…) de PATH ferait exécuter un binaire du dossier courant.
    if (trimmed === '' || !p.isAbsolute(trimmed)) return;
    if (/[\u0000-\u001f]/.test(trimmed)) return;
    const norm = p.normalize(trimmed);
    // Seuls le réglage et DATABRIDGE_TOOLS_DIR, explicitement désignés, échappent à cette règle.
    if ((origin === 'path' || origin === 'default') && unsafePathEntryReason(norm, appDir, platform) !== null) return;
    const key = platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ dir: norm, origin });
  };
  add(opts.toolsDir ?? null, 'settings');
  add(env.DATABRIDGE_TOOLS_DIR, 'env');
  const delimiter = platform === 'win32' ? ';' : ':';
  for (const entry of readPathVar(env, platform).split(delimiter)) add(entry, 'path');
  for (const dir of defaultDirs(platform, env)) add(dir, 'default');
  return out;
}

export function executableName(name: ToolName, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? `${name}.exe` : name;
}

/** Extrait `100.16.1` de `mongodump version: 100.16.1` (accepte `r100.9.4`). */
export function parseToolVersion(output: string): string | null {
  const m = /\bversion:?\s*r?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(output);
  if (!m) return null;
  return `${m[1]}.${m[2]}.${m[3] ?? '0'}`;
}

/** Comparaison numérique `a.b.c` : négatif si a < b, 0 si égal, positif si a > b. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function isSupportedVersion(version: string): boolean {
  return compareVersions(version, MIN_TOOLS_VERSION) >= 0;
}

export type BinaryCheck = { status: 'missing' } | { status: 'rejected'; reason: string } | { status: 'ok' };

/**
 * Contrôle d'un binaire candidat : absent (ignoré sans bruit), refusé (raison donnée) ou accepté.
 * Refusé : pas un fichier ordinaire après résolution des liens, non exécutable, propriétaire
 * autre que l'utilisateur courant ou root, fichier ou dossier parent modifiable par le groupe
 * ou par les autres (sous Windows : fichier ordinaire uniquement).
 */
export async function inspectBinary(
  file: string,
  opts: { platform?: NodeJS.Platform; uid?: number } = {},
): Promise<BinaryCheck> {
  const platform = opts.platform ?? process.platform;
  let real: string;
  let st: fs.Stats;
  try {
    real = await fs.promises.realpath(file);
    st = await fs.promises.stat(real);
  } catch {
    return { status: 'missing' };
  }
  if (!st.isFile()) return { status: 'rejected', reason: 'Pas un fichier ordinaire.' };
  if (platform === 'win32') return { status: 'ok' };
  try {
    await fs.promises.access(real, fs.constants.X_OK);
  } catch {
    return { status: 'rejected', reason: 'Non exécutable.' };
  }
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  if (st.uid !== 0 && st.uid !== uid) return { status: 'rejected', reason: 'Appartient à un autre utilisateur.' };
  if ((st.mode & 0o022) !== 0) return { status: 'rejected', reason: 'Modifiable par d’autres utilisateurs (groupe ou autres).' };
  try {
    const parent = await fs.promises.stat(path.dirname(real));
    if (parent.uid !== 0 && parent.uid !== uid) return { status: 'rejected', reason: 'Son dossier appartient à un autre utilisateur.' };
    if ((parent.mode & 0o022) !== 0) return { status: 'rejected', reason: 'Son dossier est modifiable par d’autres utilisateurs (groupe ou autres).' };
  } catch {
    return { status: 'rejected', reason: 'Son dossier ne peut pas être contrôlé.' };
  }
  return { status: 'ok' };
}

/** `<exe> --version` sans shell, environnement minimal, délai borné. */
export function defaultRunVersion(exe: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      ['--version'],
      {
        shell: false,
        windowsHide: true,
        timeout: VERSION_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        env: minimalToolEnv() as NodeJS.ProcessEnv,
      },
      (err, stdout, stderr) => {
        if (err) reject(err);
        else resolve(`${stdout}\n${stderr}`);
      },
    );
  });
}

type LocateResult = { ok: true; info: ToolInfo } | { ok: false; problem: ToolProblem };

/** Cherche un outil dans les dossiers candidats ; retient le premier valide. */
export async function locateTool(name: ToolName, opts: LocateOptions = {}): Promise<LocateResult> {
  const platform = opts.platform ?? process.platform;
  const p = pathApi(platform);
  const injected = opts.isExecutable;
  const check = async (exe: string): Promise<BinaryCheck> =>
    injected ? ((await injected(exe)) ? { status: 'ok' } : { status: 'missing' }) : inspectBinary(exe, { platform });
  const runVersion = opts.runVersion ?? defaultRunVersion;
  const file = executableName(name, platform);
  const rejected: { path: string; reason: string }[] = [];
  let sawOld = false;
  let sawUnreadable = false;

  for (const cand of candidateDirs(opts)) {
    const exe = p.join(cand.dir, file);
    const verdict = await check(exe);
    if (verdict.status === 'missing') continue;
    if (verdict.status === 'rejected') {
      rejected.push({ path: exe, reason: verdict.reason });
      continue;
    }
    let output: string;
    try {
      output = await runVersion(exe);
    } catch (err) {
      sawUnreadable = true;
      rejected.push({ path: exe, reason: redact(`échec de --version : ${(err as Error).message ?? String(err)}`) });
      continue;
    }
    const version = parseToolVersion(output);
    if (version === null) {
      sawUnreadable = true;
      rejected.push({ path: exe, reason: 'Version illisible.' });
      continue;
    }
    if (!isSupportedVersion(version)) {
      sawOld = true;
      rejected.push({ path: exe, reason: `Version ${version} < ${MIN_TOOLS_VERSION}.` });
      continue;
    }
    return { ok: true, info: { name, path: exe, version, origin: cand.origin } };
  }

  const code: ToolProblemCode = sawOld ? 'VERSION_TOO_OLD' : sawUnreadable ? 'VERSION_UNREADABLE' : 'NOT_FOUND';
  const message =
    code === 'VERSION_TOO_OLD'
      ? `${name} est trop ancien : la version 100.9 ou ultérieure est requise.`
      : code === 'VERSION_UNREADABLE'
        ? `${name} a été trouvé mais n’a pas répondu correctement à --version.`
        : `${name} est introuvable.`;
  return { ok: false, problem: { name, code, message, rejected } };
}

/** Recherche des deux outils et diagnostic complet. */
export async function locateTools(opts: LocateOptions = {}): Promise<ToolsStatus> {
  const platform = opts.platform ?? process.platform;
  const [dump, restore] = await Promise.all([locateTool('mongodump', opts), locateTool('mongorestore', opts)]);
  const problems: ToolProblem[] = [];
  if (!dump.ok) problems.push(dump.problem);
  if (!restore.ok) problems.push(restore.problem);
  return {
    ok: problems.length === 0,
    mongodump: dump.ok ? dump.info : null,
    mongorestore: restore.ok ? restore.info : null,
    problems,
    searched: candidateDirs(opts),
    minVersion: MIN_TOOLS_VERSION,
    hints: installHints(platform),
  };
}
