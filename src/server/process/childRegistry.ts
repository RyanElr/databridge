import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getDataPaths, isInside, type Env } from '../config/paths';
import { ensurePrivateDir, FILE_MODE } from '../security/fsPerms';

/**
 * Suivi des processus mongodump / mongorestore lancés par CE serveur, pour le cas où le
 * serveur est tué brutalement (SIGKILL, plantage) : ses enfants peuvent alors lui survivre.
 *
 * - au lancement d'un outil : fiche `<dataDir>/children/<pid>.json` (0600, dossier 0700) avec
 *   le PID, l'exécutable, le fichier `--config` (chemin unique : il contient l'opId) et le PID
 *   du serveur ; fiche supprimée quand l'outil se termine ;
 * - au démarrage suivant (`reapOrphanTools`) : pour chaque fiche dont le serveur propriétaire
 *   n'existe plus, le processus n'est arrêté QUE si `ps` confirme qu'il s'agit bien de notre
 *   outil : ligne de commande commençant par l'exécutable enregistré ET contenant exactement
 *   `--config=<fichier enregistré>`. Sinon (PID réutilisé, vérification impossible) : rien.
 * - Windows : pas de `ps` ; aucune vérification fiable, donc aucun arrêt (limite connue).
 * Aucune donnée sensible dans les fiches (le fichier --config n'est qu'un chemin).
 */

export interface ChildRecord {
  pid: number;
  tool: string;
  executable: string;
  configFile: string;
  ownerPid: number;
  startedAt: string;
}

export function childrenDir(env: Env = process.env): string {
  return path.join(getDataPaths(env).dataDir, 'children');
}

function recordPath(pid: number, env: Env): string {
  return path.join(childrenDir(env), `${pid}.json`);
}

/** Enregistre un outil lancé. Renvoie la fonction de retrait (appelée à sa fin). Ne lève jamais. */
export function trackChild(
  input: { pid: number; tool: string; executable: string; args: readonly string[] },
  env: Env = process.env,
): () => void {
  const configArg = input.args.find((a) => a.startsWith('--config='));
  if (!configArg || !Number.isInteger(input.pid) || input.pid <= 0) return () => {};
  const record: ChildRecord = {
    pid: input.pid,
    tool: input.tool,
    executable: input.executable,
    configFile: configArg.slice('--config='.length),
    ownerPid: process.pid,
    startedAt: new Date().toISOString(),
  };
  const file = recordPath(input.pid, env);
  try {
    ensurePrivateDir(childrenDir(env));
    fs.writeFileSync(file, JSON.stringify(record), { mode: FILE_MODE });
  } catch {
    return () => {};
  }
  return () => {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // ignoré
    }
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM : le processus existe mais appartient à un autre utilisateur (jamais le nôtre).
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Ligne de commande complète d'un processus (`ps`, sans shell), `null` si illisible. */
export function commandLineOf(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { timeout: 5_000, windowsHide: true }, (err, out) => {
      if (err) return resolve(null);
      const line = String(out).trim();
      resolve(line.length > 0 ? line : null);
    });
  });
}

/** Vrai uniquement si la ligne de commande prouve qu'il s'agit de l'outil enregistré. */
export function isOurTool(commandLine: string | null, record: ChildRecord): boolean {
  if (!commandLine) return false;
  if (!path.isAbsolute(record.executable) || !record.configFile) return false;
  if (!commandLine.startsWith(`${record.executable} `)) return false;
  // Chemins pouvant contenir des espaces (« Application Support ») : recherche exacte délimitée.
  const needle = ` --config=${record.configFile}`;
  const at = commandLine.indexOf(needle);
  if (at === -1) return false;
  const after = commandLine.charAt(at + needle.length);
  return after === '' || after === ' ';
}

export interface ReapResult {
  /** PID arrêtés (vérifiés comme nos outils). */
  stopped: number[];
  /** Fiches ignorées : propriétaire encore vivant, processus absent ou non vérifiable. */
  skipped: number;
}

export interface ReapOptions {
  env?: Env;
  platform?: NodeJS.Platform;
  graceMs?: number;
  /** Tests : lecture de la ligne de commande injectée. */
  readCommandLine?: (pid: number) => Promise<string | null>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Au démarrage : arrête les outils orphelins d'une exécution précédente (vérifiés), puis efface leurs fiches. */
export async function reapOrphanTools(opts: ReapOptions = {}): Promise<ReapResult> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const read = opts.readCommandLine ?? commandLineOf;
  const dir = childrenDir(env);
  const result: ReapResult = { stopped: [], skipped: 0 };
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return result;
  }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    if (!isInside(dir, file)) continue;
    let record: ChildRecord;
    try {
      record = JSON.parse(await fs.promises.readFile(file, 'utf8')) as ChildRecord;
    } catch {
      await fs.promises.rm(file, { force: true }).catch(() => {});
      continue;
    }
    // Propriétaire vivant (autre instance, ou ce processus) : on n'y touche pas.
    if (record.ownerPid === process.pid || (Number.isInteger(record.ownerPid) && isAlive(record.ownerPid))) {
      result.skipped++;
      continue;
    }
    if (platform !== 'win32' && Number.isInteger(record.pid) && record.pid > 1 && isAlive(record.pid)) {
      if (isOurTool(await read(record.pid), record)) {
        try {
          process.kill(record.pid, 'SIGTERM');
        } catch {
          // déjà terminé
        }
        const deadline = Date.now() + (opts.graceMs ?? 5_000);
        while (Date.now() < deadline && isAlive(record.pid)) await sleep(100);
        // Toujours le même processus (revérifié) : arrêt forcé.
        if (isAlive(record.pid) && isOurTool(await read(record.pid), record)) {
          try {
            process.kill(record.pid, 'SIGKILL');
          } catch {
            // ignoré
          }
        }
        result.stopped.push(record.pid);
      } else {
        result.skipped++;
      }
    }
    await fs.promises.rm(file, { force: true }).catch(() => {});
  }
  return result;
}
