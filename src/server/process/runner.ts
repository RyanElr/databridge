import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Env } from '../config/paths';
import type { ProgressTracker } from '../operations/progress';
import { isShutdownAbort } from '../operations/registry';
import { redact, redactError, registerSecret, secretVariants } from '../security/redact';
import type { LogLevel, LogSource, ProgressState } from '../types';
import { assertArgsAllowed, type BuiltToolArgs, type ToolKind } from './argBuilder';
import { trackChild } from './childRegistry';
import type { ParsedLineResult, ParsedToolLine } from './parsers/common';
import { parseMongodumpLine } from './parsers/mongodump';
import { parseMongorestoreLine } from './parsers/mongorestore';

/**
 * Exécution de mongodump / mongorestore (cf. ARCHITECTURE F) :
 * - `spawn(cheminAbsolu, args, { shell: false, windowsHide: true, stdio: ['ignore','pipe','pipe'] })`,
 *   arguments séparés, construits UNIQUEMENT par `argBuilder.ts` (type marqué + recontrôle) ;
 * - environnement minimal (liste blanche, aucune variable `MONGO*`) ;
 * - stderr (et stdout) découpés par ligne → `redact()` → parseur → journal / progression ;
 * - annulation : macOS/Linux SIGINT, puis SIGTERM après 10 s, puis SIGKILL après 20 s ;
 *   Windows : `child.kill()` (TerminateProcess, pas de signal doux possible sans console) ;
 * - résultat : issue, code de sortie, dernière erreur (masquée), bilan par collection.
 * Les secrets ne passent jamais par les arguments (`--config` les porte) ni par les journaux.
 */

export const TERM_AFTER_MS = 10_000;
export const KILL_AFTER_MS = 20_000;
/** Longueur maximale d'une ligne journalisée (le reste est tronqué). */
export const MAX_LINE_LENGTH = 8_192;
/** Délai d'attente de la fermeture des flux après la fin du processus. */
const CLOSE_GRACE_MS = 2_000;

export class ToolRunError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ToolRunError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Environnement minimal

const POSIX_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
const WINDOWS_ENV_KEYS = [
  'SYSTEMROOT',
  'WINDIR',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'PATH',
  'PATHEXT',
  'LOCALAPPDATA',
  'APPDATA',
  'PROGRAMDATA',
];

/**
 * Environnement transmis aux outils : liste blanche de variables système, jamais de
 * variable `MONGO*` ni `DATABRIDGE_*`, ni rien d'autre de l'environnement du serveur.
 */
export function minimalToolEnv(env: Env = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const wanted = new Set(platform === 'win32' ? WINDOWS_ENV_KEYS : POSIX_ENV_KEYS);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    const k = platform === 'win32' ? key.toUpperCase() : key;
    if (!wanted.has(k)) continue;
    if (/^MONGO/i.test(key)) continue;
    out[key] = value;
  }
  if (platform !== 'win32' && out.PATH === undefined) out.PATH = '/usr/bin:/bin';
  return out;
}

// ---------------------------------------------------------------------------
// Découpage en lignes

/** Découpe un flux en lignes (`\n`, `\r\n` ou `\r`), UTF-8 sûr, lignes bornées. */
export class LineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private overflow = false;

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: Buffer | string): void {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let idx: number;
    while ((idx = this.buffer.search(/\r\n|\n|\r/)) !== -1) {
      const sepLen = this.buffer.startsWith('\r\n', idx) ? 2 : 1;
      // `\r` final : attendre le morceau suivant (peut-être `\r\n`).
      if (this.buffer[idx] === '\r' && sepLen === 1 && idx === this.buffer.length - 1) break;
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + sepLen);
      this.emit(line);
    }
    if (this.buffer.length > MAX_LINE_LENGTH) {
      if (!this.overflow) this.onLine(`${this.buffer.slice(0, MAX_LINE_LENGTH)}…`);
      this.overflow = true;
      this.buffer = '';
    }
  }

  end(): void {
    this.buffer += this.decoder.end();
    if (this.buffer.length > 0) this.emit(this.buffer.replace(/\r$/, ''));
    this.buffer = '';
  }

  private emit(line: string): void {
    if (this.overflow) {
      // Fin d'une ligne trop longue déjà tronquée.
      this.overflow = false;
      return;
    }
    if (line.length === 0) return;
    this.onLine(line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}…` : line);
  }
}

// ---------------------------------------------------------------------------
// Exécution

export interface ToolLogSink {
  log(level: LogLevel, source: LogSource, message: string): void;
  progress?(state: ProgressState): void;
}

export interface ToolLineEvent extends ParsedLineResult {
  stream: 'stderr' | 'stdout';
}

export interface RunToolOptions {
  /** Chemin absolu renvoyé par `toolLocator`. */
  executable: string;
  /** Arguments construits par `buildDumpArgs` / `buildRestoreArgs`. */
  args: BuiltToolArgs;
  signal?: AbortSignal;
  /** Secrets à masquer pendant l'exécution (en plus de ceux déjà enregistrés). */
  secrets?: readonly string[];
  /** Journal et progression (ex. `OperationContext`). */
  sink?: ToolLogSink;
  /** Chaque ligne, déjà masquée et analysée. */
  onLine?: (event: ToolLineEvent) => void;
  /**
   * Suivi de progression à alimenter. Les espaces de noms sont ceux qu'écrit l'outil :
   * source pour mongodump, destination (après renommage) pour mongorestore.
   */
  tracker?: ProgressTracker;
  /** Lancé dès que le processus existe (tests : vérification de `ps`). */
  onSpawn?: (pid: number) => void;
  env?: Env;
  platform?: NodeJS.Platform;
  termAfterMs?: number;
  killAfterMs?: number;
}

export type ToolOutcome = 'succeeded' | 'failed' | 'cancelled';
export type KillStep = 'SIGINT' | 'SIGTERM' | 'SIGKILL' | 'terminate';

export interface ToolCollectionResult {
  ns: string;
  docs: number | null;
  failures: number | null;
  status: 'running' | 'done' | 'failed';
}

export interface ToolRunResult {
  tool: ToolKind;
  outcome: ToolOutcome;
  /** Vrai si l'annulation a été demandée (même si l'outil a fini avant). */
  cancelRequested: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Dernière erreur, déjà masquée ; `null` en cas de succès. */
  lastError: string | null;
  durationMs: number;
  collections: ToolCollectionResult[];
  /** Bilan final de mongorestore (`null` pour mongodump ou s'il n'a pas été écrit). */
  summary: { restored: number; failed: number } | null;
  /** Signaux envoyés lors de l'annulation, dans l'ordre. */
  killSteps: KillStep[];
}

const URI_IN_ARG_RE = /mongodb(?:\+srv)?:\/\//i;
/** En dessous, une comparaison de sous-chaîne donnerait des faux positifs (`db`, `gzip`…). */
const MIN_SECRET_CHECK_LENGTH = 6;

/** Refuse tout argument qui porterait une URI ou l'un des secrets connus. */
export function assertNoSecretInArgs(args: readonly string[], secrets: readonly string[] = []): void {
  for (const arg of args) {
    if (URI_IN_ARG_RE.test(arg)) throw new ToolRunError('SECRET_IN_ARGS', 'Une URI ne doit jamais figurer dans les arguments.');
  }
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < MIN_SECRET_CHECK_LENGTH) continue;
    const variants = secretVariants(secret).filter((v) => v.length >= MIN_SECRET_CHECK_LENGTH);
    if (args.some((a) => variants.some((v) => a.includes(v)))) {
      throw new ToolRunError('SECRET_IN_ARGS', 'Un secret ne doit jamais figurer dans les arguments.');
    }
  }
}

function assertExecutableMatches(executable: string, tool: ToolKind, platform: NodeJS.Platform): void {
  const api = platform === 'win32' ? path.win32 : path.posix;
  if (typeof executable !== 'string' || !api.isAbsolute(executable)) {
    throw new ToolRunError('TOOL_PATH_INVALID', 'Un chemin absolu vers l’outil est attendu.');
  }
  let base = api.basename(executable);
  if (platform === 'win32') base = base.toLowerCase().replace(/\.exe$/, '');
  if (base !== tool) throw new ToolRunError('TOOL_PATH_INVALID', `L’exécutable ne correspond pas à ${tool}.`);
}

/** Applique une ligne analysée au suivi de progression. Renvoie vrai si la progression a changé. */
function applyToTracker(tracker: ProgressTracker, parsed: ParsedToolLine, terminated: Set<string>): boolean {
  switch (parsed.kind) {
    case 'collectionStart':
      tracker.updateCollection(parsed.ns, { status: 'running' });
      return true;
    case 'docsProgress':
      tracker.updateCollection(parsed.ns, { docsDone: parsed.docsDone, docsTotal: parsed.docsTotal, status: 'running' });
      return true;
    case 'bytesProgress': {
      // Octets par collection (espace de noms écrit par l'outil : destination pour mongorestore).
      tracker.setCollectionBytes(parsed.ns, parsed.bytesDone);
      tracker.updateCollection(parsed.ns, { status: 'running' });
      return true;
    }
    case 'collectionDone': {
      const failed = terminated.has(parsed.ns) || (parsed.failures ?? 0) > 0;
      tracker.updateCollection(parsed.ns, { docsDone: parsed.docs, status: failed ? 'failed' : 'done' });
      return true;
    }
    case 'terminated':
      tracker.updateCollection(parsed.ns, { status: 'failed' });
      return true;
    default:
      return false;
  }
}

/**
 * Lance l'outil et attend sa fin. Ne rejette que pour une erreur de programmation
 * (arguments non construits par argBuilder, secret dans les arguments, chemin invalide) ;
 * toute erreur d'exécution est renvoyée dans `ToolRunResult`.
 */
export async function runTool(opts: RunToolOptions): Promise<ToolRunResult> {
  const platform = opts.platform ?? process.platform;
  const { tool, args } = opts.args;
  if (tool !== 'mongodump' && tool !== 'mongorestore') throw new ToolRunError('TOOL_INVALID', 'Outil inconnu.');
  assertArgsAllowed(tool, args);
  assertNoSecretInArgs(args, opts.secrets);
  assertExecutableMatches(opts.executable, tool, platform);

  const unregister = (opts.secrets ?? []).map((s) => registerSecret(s));
  const parse = tool === 'mongodump' ? parseMongodumpLine : parseMongorestoreLine;
  const started = Date.now();
  const collections = new Map<string, ToolCollectionResult>();
  const terminated = new Set<string>();
  const killSteps: KillStep[] = [];
  let summary = null as ToolRunResult['summary'];
  let lastToolError: string | null = null;
  let lastErrorLine: string | null = null;

  const collection = (ns: string): ToolCollectionResult => {
    let c = collections.get(ns);
    if (!c) {
      c = { ns, docs: null, failures: null, status: 'running' };
      collections.set(ns, c);
    }
    return c;
  };

  const handleLine = (raw: string, stream: 'stderr' | 'stdout') => {
    const safe = redact(raw);
    const result = parse(safe);
    const { parsed, level, message } = result;
    switch (parsed.kind) {
      case 'collectionStart':
      case 'collectionSeen':
        collection(parsed.ns);
        break;
      case 'collectionDone': {
        const c = collection(parsed.ns);
        c.docs = parsed.docs;
        c.failures = parsed.failures ?? null;
        c.status = terminated.has(parsed.ns) || (parsed.failures ?? 0) > 0 ? 'failed' : 'done';
        break;
      }
      case 'terminated':
        terminated.add(parsed.ns);
        collection(parsed.ns).status = 'failed';
        break;
      case 'summary':
        summary = { restored: parsed.restored, failed: parsed.failed };
        break;
      case 'error':
        lastToolError = parsed.message;
        break;
      default:
        break;
    }
    if (level === 'error') lastErrorLine = message;
    // Les lignes de progression sont fréquentes et sans information durable : pas de journal.
    const isProgress = parsed.kind === 'docsProgress' || parsed.kind === 'bytesProgress';
    if (!isProgress) opts.sink?.log(level, tool, message);
    if (opts.tracker && applyToTracker(opts.tracker, parsed, terminated)) {
      opts.sink?.progress?.(opts.tracker.snapshot());
    }
    opts.onLine?.({ ...result, stream });
  };

  const finish = (
    partial: Pick<ToolRunResult, 'exitCode' | 'signal'> & { spawnError?: string },
    cancelRequested: boolean,
  ): ToolRunResult => {
    let outcome: ToolOutcome;
    if (partial.spawnError === undefined && partial.exitCode === 0 && (summary === null || summary.failed === 0)) {
      outcome = 'succeeded';
    } else if (cancelRequested) {
      outcome = 'cancelled';
    } else {
      outcome = 'failed';
    }
    let lastError: string | null = null;
    if (outcome !== 'succeeded') {
      lastError =
        partial.spawnError ??
        lastToolError ??
        lastErrorLine ??
        (summary !== null && summary.failed > 0 ? (summary.failed === 1 ? '1 document en échec.' : `${summary.failed} documents en échec.`) : null) ??
        (cancelRequested
          ? isShutdownAbort(opts.signal)
            ? 'Arrêt de l’application.'
            : 'Opération annulée.'
          : partial.signal
            ? `${tool} a été arrêté par le signal ${partial.signal}.`
            : `${tool} s’est terminé avec le code ${partial.exitCode ?? 'inconnu'}.`);
      lastError = redact(lastError);
      for (const c of collections.values()) if (c.status === 'running') c.status = 'failed';
      if (opts.tracker) {
        for (const c of collections.values()) {
          if (c.status === 'failed') opts.tracker.updateCollection(c.ns, { status: 'failed' });
        }
      }
    }
    return {
      tool,
      outcome,
      cancelRequested,
      exitCode: partial.exitCode,
      signal: partial.signal,
      lastError,
      durationMs: Date.now() - started,
      collections: [...collections.values()].map((c) => ({ ...c })),
      summary,
      killSteps: [...killSteps],
    };
  };

  try {
    if (opts.signal?.aborted) {
      const why = isShutdownAbort(opts.signal) ? 'Arrêt de l’application avant le démarrage.' : 'Opération annulée avant le démarrage.';
      return finish({ exitCode: null, signal: null, spawnError: why }, true);
    }

    return await new Promise<ToolRunResult>((resolve) => {
      let child: ChildProcess;
      const timers: NodeJS.Timeout[] = [];
      let cancelRequested = false;
      let settled = false;
      let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;

      const stderrSplitter = new LineSplitter((l) => handleLine(l, 'stderr'));
      const stdoutSplitter = new LineSplitter((l) => handleLine(l, 'stdout'));

      const settle = (partial: Pick<ToolRunResult, 'exitCode' | 'signal'> & { spawnError?: string }) => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        opts.signal?.removeEventListener('abort', onAbort);
        try {
          stderrSplitter.end();
          stdoutSplitter.end();
        } catch {
          // ignore
        }
        resolve(finish(partial, cancelRequested));
      };

      const sendSignal = (step: KillStep) => {
        if (exitInfo !== null || child.exitCode !== null || child.signalCode !== null) return;
        killSteps.push(step);
        try {
          if (step === 'terminate') child.kill();
          else child.kill(step);
        } catch {
          // processus déjà terminé
        }
      };

      function onAbort() {
        if (cancelRequested) return;
        cancelRequested = true;
        // Arrêt de l'application (registry.interrupt) : jamais présenté comme une annulation.
        opts.sink?.log(
          'warn',
          'app',
          isShutdownAbort(opts.signal) ? `Arrêt de l’application : arrêt de ${tool}.` : `Annulation demandée : arrêt de ${tool}.`,
        );
        if (platform === 'win32') {
          sendSignal('terminate');
          return;
        }
        sendSignal('SIGINT');
        timers.push(setTimeout(() => sendSignal('SIGTERM'), opts.termAfterMs ?? TERM_AFTER_MS));
        timers.push(setTimeout(() => sendSignal('SIGKILL'), opts.killAfterMs ?? KILL_AFTER_MS));
      }

      try {
        child = spawn(opts.executable, [...args], {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: minimalToolEnv(opts.env ?? process.env, platform) as NodeJS.ProcessEnv,
        });
      } catch (err) {
        settle({ exitCode: null, signal: null, spawnError: `Impossible de démarrer ${tool} : ${redactError(err)}` });
        return;
      }

      child.stderr?.on('data', (chunk: Buffer) => stderrSplitter.push(chunk));
      child.stdout?.on('data', (chunk: Buffer) => stdoutSplitter.push(chunk));

      child.on('error', (err) => {
        if (child.pid === undefined) {
          settle({ exitCode: null, signal: null, spawnError: `Impossible de démarrer ${tool} : ${redactError(err)}` });
        }
      });
      child.on('exit', (code, signal) => {
        exitInfo = { code, signal };
        // Si un flux reste ouvert (processus petit-enfant), ne pas attendre indéfiniment.
        const t = setTimeout(() => settle({ exitCode: code, signal }), CLOSE_GRACE_MS);
        t.unref();
        timers.push(t);
      });
      child.on('close', (code, signal) => {
        settle({ exitCode: exitInfo?.code ?? code, signal: exitInfo?.signal ?? signal });
      });

      if (child.pid !== undefined) {
        // Fiche de suivi : permet d'arrêter l'outil au démarrage suivant si le serveur est tué.
        unregister.push(trackChild({ pid: child.pid, tool, executable: opts.executable, args }));
        opts.onSpawn?.(child.pid);
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      if (opts.signal?.aborted) onAbort();
    });
  } finally {
    for (const u of unregister) u();
  }
}

/** Transforme un résultat non réussi en erreur (code stable, message masqué). */
export function assertToolSucceeded(result: ToolRunResult): void {
  if (result.outcome === 'succeeded') return;
  if (result.outcome === 'cancelled') throw new ToolRunError('CANCELLED', `${result.tool} annulé.`);
  throw new ToolRunError('TOOL_FAILED', redact(`Échec de ${result.tool} : ${result.lastError ?? 'erreur inconnue'}`));
}
