import { utilityProcess, type UtilityProcess } from 'electron';
import path from 'node:path';
import { HOST, isHealthPayload, getJson, localOrigin, sessionCookieHeader } from './net.js';

/**
 * Serveur Next autonome (`.next/standalone/server.js`) lancé dans un `utilityProcess` Electron :
 * le Node embarqué d'Electron l'exécute, sans dépendre d'un Node installé sur la machine.
 *
 * Arrêt propre : message `{ type: 'shutdown' }` → `serverEntry` déclenche les gestionnaires
 * SIGTERM du serveur (Next + `src/server/operations/cleanup.ts` : annulation des opérations,
 * arrêt des outils MongoDB enfants, fermeture de SQLite), sur toutes les plateformes.
 * Filet de sécurité : `kill()` si le serveur n'est pas sorti dans le délai.
 */

/** Délai d'arrêt : 25 s de grâce côté serveur (SHUTDOWN_GRACE_MS) + 5 s de sortie forcée + marge. */
export const STOP_TIMEOUT_MS = 35_000;
export const START_TIMEOUT_MS = 60_000;
const LOG_TAIL_LINES = 40;

export interface LocalServerOptions {
  /** Chemin absolu de `server.js` (serveur Next autonome). */
  serverScript: string;
  /** Chemin absolu du point d'entrée compilé `serverEntry.js`. */
  entryScript: string;
  port: number;
  dataDir: string;
  /** Secret de session de lancement (32 octets aléatoires, base64url), cf. `src/server/security/sessionAuth.ts`. */
  sessionSecret: string;
}

export interface ServerExit {
  code: number;
  expected: boolean;
}

/** Variables transmises au serveur : environnement courant, sans réglage dangereux, plus les valeurs imposées. */
export function buildServerEnv(
  base: Record<string, string | undefined>,
  opts: { port: number; dataDir: string; sessionSecret: string },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (typeof v !== 'string') continue;
    // Jamais d'options Node injectées, pas de mode « Node » d'Electron, jamais de session héritée.
    if (k === 'NODE_OPTIONS' || k === 'ELECTRON_RUN_AS_NODE' || k === 'DATABRIDGE_SESSION_SECRET' || k === 'DATABRIDGE_DESKTOP') continue;
    env[k] = v;
  }
  env.NODE_ENV = 'production';
  env.NEXT_TELEMETRY_DISABLED = '1';
  env.HOSTNAME = HOST;
  env.PORT = String(opts.port);
  env.DATABRIDGE_PORT = String(opts.port);
  env.DATABRIDGE_DATA_DIR = opts.dataDir;
  // Secret de session : le serveur exige le cookie correspondant sur toute requête ; pas de lien d'amorçage.
  env.DATABRIDGE_SESSION_SECRET = opts.sessionSecret;
  env.DATABRIDGE_DESKTOP = '1';
  return env;
}

export class LocalServer {
  private child: UtilityProcess | null = null;
  private exitPromise: Promise<ServerExit> | null = null;
  private stopRequested = false;
  private exited = false;
  private readonly tail: string[] = [];
  /** Appelé si le serveur s'arrête sans qu'on le lui ait demandé. */
  onUnexpectedExit: ((exit: ServerExit) => void) | null = null;

  constructor(private readonly opts: LocalServerOptions) {}

  get origin(): string {
    return localOrigin(this.opts.port);
  }

  /** Vrai entre `start()` et la sortie du processus. */
  get running(): boolean {
    return this.child !== null && !this.exited;
  }

  /** Dernières lignes de journal du serveur (déjà expurgées de leurs secrets par le serveur). */
  logTail(): string {
    return this.tail.join('\n');
  }

  private record(chunk: Buffer, stream: NodeJS.WriteStream): void {
    const text = chunk.toString('utf8');
    try {
      stream.write(text);
    } catch {
      // Sortie standard fermée (application lancée depuis le Finder) : ignoré.
    }
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === '') continue;
      this.tail.push(line.length > 500 ? `${line.slice(0, 500)}…` : line);
      if (this.tail.length > LOG_TAIL_LINES) this.tail.shift();
    }
  }

  start(): void {
    if (this.child) throw new Error('Serveur déjà démarré.');
    const child = utilityProcess.fork(this.opts.entryScript, [this.opts.serverScript], {
      env: buildServerEnv(process.env, { port: this.opts.port, dataDir: this.opts.dataDir, sessionSecret: this.opts.sessionSecret }),
      cwd: path.dirname(this.opts.serverScript),
      stdio: 'pipe',
      serviceName: 'DataBridge Server',
    });
    this.child = child;
    child.stdout?.on('data', (c: Buffer) => this.record(c, process.stdout));
    child.stderr?.on('data', (c: Buffer) => this.record(c, process.stderr));
    this.exitPromise = new Promise<ServerExit>((resolve) => {
      child.once('exit', (code: number) => {
        this.exited = true;
        const exit = { code, expected: this.stopRequested };
        resolve(exit);
        if (!exit.expected) this.onUnexpectedExit?.(exit);
      });
    });
  }

  /** Attend que `/api/health` réponde ; échoue si le serveur sort ou si le délai expire. */
  async waitUntilHealthy(timeoutMs: number = START_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let exitCode: number | null = null;
    void this.exitPromise?.then((e) => {
      exitCode = e.code;
    });
    while (Date.now() < deadline) {
      if (this.exited) {
        throw new Error(`Le serveur local s’est arrêté pendant le démarrage (code ${String(exitCode)}).`);
      }
      const cookie = sessionCookieHeader(this.opts.port, this.opts.sessionSecret);
      if (isHealthPayload(await getJson(`${this.origin}/api/health`, 2000, { Cookie: cookie }))) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Le serveur local n’a pas répondu en ${Math.round(timeoutMs / 1000)} s.`);
  }

  /** Arrêt propre (idempotent) ; `kill()` en dernier recours. */
  async stop(timeoutMs: number = STOP_TIMEOUT_MS): Promise<ServerExit | null> {
    const child = this.child;
    const done = this.exitPromise;
    if (!child || !done) return null;
    if (this.exited) return done;
    this.stopRequested = true;
    try {
      child.postMessage({ type: 'shutdown' });
    } catch {
      child.kill();
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const result = await Promise.race([done, timeout]);
    if (timer) clearTimeout(timer);
    if (result !== null) return result;
    console.error('[desktop] Le serveur local ne s’est pas arrêté à temps : arrêt forcé.');
    child.kill();
    return Promise.race([done, new Promise<null>((r) => setTimeout(() => r(null), 5000))]);
  }
}

/* ------------------------------------------------------------------ */
/* Opérations en cours (confirmation de fermeture)                    */
/* ------------------------------------------------------------------ */

const ACTIVE_STATUSES = ['queued', 'running', 'cancelling'] as const;

/** Jeton anti-CSRF lu dans la page (balise `<meta name="dbx-csrf">`), comme le fait l'interface. */
async function readSessionToken(origin: string, cookie: string): Promise<string | null> {
  try {
    // `/` redirige vers la page d'accueil (même origine) : redirection suivie, cookie conservé.
    const res = await fetch(`${origin}/`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(5000) });
    if (new URL(res.url).origin !== origin) return null;
    if (!res.ok) return null;
    const html = await res.text();
    const m = /<meta\s+name="dbx-csrf"\s+content="([A-Za-z0-9_-]{16,128})"/.exec(html);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Nombre d'opérations actives (`queued` / `running` / `cancelling`), `null` si indéterminé.
 * `cookie` : en-tête `Cookie` portant le secret de session du serveur.
 */
export async function countActiveOperations(origin: string, cookie: string): Promise<number | null> {
  const token = await readSessionToken(origin, cookie);
  if (token === null) return null;
  let total = 0;
  for (const status of ACTIVE_STATUSES) {
    const body = await getJson(`${origin}/api/operations?status=${status}&limit=1`, 5000, { 'X-DBX-Token': token, Cookie: cookie });
    const n = (body as { ok?: boolean; data?: { total?: unknown } } | null)?.data?.total;
    if (typeof n !== 'number' || !Number.isFinite(n)) return null;
    total += n;
  }
  return total;
}
