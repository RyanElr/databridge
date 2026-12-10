// Lanceur commun (multiplateforme, sans shell) des commandes `next dev` / `next build` et du
// serveur de production autonome (`output: 'standalone'`, cf. next.config.ts).
// - NEXT_TELEMETRY_DISABLED=1 : aucune télémétrie envoyée ;
// - HOSTNAME=127.0.0.1 : écoute sur le bouclage uniquement ;
// - port : DATABRIDGE_PORT, sinon PORT, sinon 4477 ;
// - PATH nettoyé : npm y ajoute `node_modules/.bin` ; ces entrées, les entrées relatives et
//   celles du dossier du projet sont retirées (sauf DATABRIDGE_TOOLS_DIR, désigné explicitement),
//   pour qu'un binaire déposé là ne soit jamais pris pour mongodump / mongorestore ;
// - DATABRIDGE_APP_DIR : dossier du projet (même règle appliquée par src/server/process/toolLocator.ts).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_PORT = 4477;
export const HOST = '127.0.0.1';

export function resolvePort(env) {
  for (const raw of [env.DATABRIDGE_PORT, env.PORT]) {
    if (raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
    console.error(`[databridge] Port invalide : ${raw}`);
    process.exit(1);
  }
  return DEFAULT_PORT;
}

function isInside(dir, root) {
  const rel = path.relative(root, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * PATH sans entrées relatives, sans `node_modules` et sans dossiers du projet
 * (DATABRIDGE_TOOLS_DIR, désigné explicitement, est conservé).
 * @param {string | undefined} raw
 * @param {{ appDir?: string, toolsDir?: string }} [opts]
 */
export function sanitizePath(raw, opts = {}) {
  const appDir = opts.appDir ?? APP_DIR;
  const toolsDir = opts.toolsDir && path.isAbsolute(opts.toolsDir) ? path.normalize(opts.toolsDir) : null;
  const kept = [];
  for (const entry of (raw ?? '').split(path.delimiter)) {
    if (entry === '' || !path.isAbsolute(entry)) continue;
    const norm = path.normalize(entry);
    if (norm !== toolsDir) {
      if (norm.split(/[\\/]+/).some((seg) => seg.toLowerCase() === 'node_modules')) continue;
      if (isInside(norm, appDir)) continue;
    }
    if (!kept.includes(norm)) kept.push(norm);
  }
  return kept.join(path.delimiter);
}

/** Environnement du serveur : télémétrie coupée, écoute sur le bouclage, port effectif, PATH nettoyé. */
export function serverEnv(port, extra = {}) {
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = sanitizePath(env[pathKey], { toolsDir: env.DATABRIDGE_TOOLS_DIR });
  return {
    ...env,
    DATABRIDGE_APP_DIR: APP_DIR,
    NEXT_TELEMETRY_DISABLED: '1',
    HOSTNAME: HOST,
    PORT: String(port),
    DATABRIDGE_PORT: String(port),
    ...extra,
  };
}

/**
 * Lance `node <args>` en relayant SIGINT / SIGTERM, et reproduit sa sortie (code ou signal).
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
export function spawnForwarding(args, env) {
  const child = spawn(process.execPath, args, { stdio: 'inherit', env, shell: false, windowsHide: true });
  const forward = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 0);
  });
  return child;
}

/** @param {'dev' | 'build'} command */
export function runNext(command) {
  const port = resolvePort(process.env);
  const require = createRequire(import.meta.url);
  const nextBin = require.resolve('next/dist/bin/next');
  const listen = command === 'build' ? [] : ['-H', HOST, '-p', String(port)];
  return spawnForwarding([nextBin, command, ...listen, ...process.argv.slice(2)], serverEnv(port));
}
