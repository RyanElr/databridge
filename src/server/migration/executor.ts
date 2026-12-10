import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from '../backup/checksum';
import { isInside } from '../config/paths';
import {
  DEST_POLL_INTERVAL_MS,
  measureDestinationCollection,
  startDestinationPoller,
  type DestinationPoller,
} from '../engines/mongodb/destinationPoller';
import { fingerprintDatabase, type DatabaseFingerprint } from '../engines/mongodb/fingerprint';
import { startSourceWatcher, type SourceWatcher, type WatchSummary } from '../engines/mongodb/sourceWatcher';
import { buildMongoUri } from '../engines/mongodb/uri';
import type { HistoryStore } from '../history';
import { ApiError } from '../http/apiErrors';
import { ProgressTracker } from '../operations/progress';
import { isShutdownAbort, OperationCancelledError } from '../operations/registry';
import { buildDumpArgs, buildRestoreArgs, type BuiltToolArgs, type ToolKind } from '../process/argBuilder';
import { runTool, type ToolRunResult } from '../process/runner';
import { createToolConfigFile, type ToolConfigHandle } from '../process/toolConfigFile';
import { ensurePrivateDir, ensurePrivateFile, writePrivateFileExclusive } from '../security/fsPerms';
import { ARCHIVE_SUFFIX, PARTIAL_SUFFIX } from '../backup/shared';
import { failedChecksMessage } from '../reports/checkMessages';
import { redact, redactError, redactErrorMessage } from '../security/redact';
import { removeOpTmpDir } from '../security/tempFiles';
import { plural, q } from '../text/fr';
import { getRuntime } from '../runtime';
import type {
  BackupRecord,
  CheckResult,
  CollectionSummary,
  MigrationPlan,
  OperationContext,
  ReadPreferenceMode,
  VerificationReport,
} from '../types';
import { normalizePlan, selectedCollections, type MigrationDryRun } from './planner';
import {
  defaultPreflightDeps,
  destinationEmptyCheck,
  formatBytes,
  openMigrationSides,
  runPreflightChecks,
  type MigrationSide,
  type MigrationSides,
  type PreflightDeps,
} from './preflight';
import {
  compareFingerprints,
  contentVerificationChecks,
  overallResult,
  quickVerificationChecks,
  resolveDeepVerifier,
  sourceNotMonitoredCheck,
  sourceVerdict,
  type DeepVerifier,
} from './verify';

/**
 * Exécution d'une migration (cf. ARCHITECTURE F, « Déroulé ») :
 *   0 preflight   : contrôle à blanc rejoué ; refus si l'empreinte du plan a changé ou si bloquant ;
 *   1 fingerprint : surveillance de la source (change stream) puis empreinte S0 (métadonnées,
 *                   index, comptes exacts ; `dbHash` seulement si `plan.hashSource`) ;
 *   2 dump        : mongodump vers `<backupDir>/<opId>.archive.gz.partial` (0600) ;
 *   3 checksum    : SHA-256 de l'archive, renommage atomique en `<opId>.archive.gz`, puis
 *                   `BackupRecord` d'origine `migration` (un arrêt brutal ne laisse qu'un
 *                   `.partial`, purgé au démarrage suivant) ;
 *   4 restore     : destination revérifiée vide, `destState = partial`, mongorestore avec renommage ;
 *   5 verify      : vérification rapide (+ hash/deep si branchés), S1 comparée à S0.
 *
 * Règles NON NÉGOCIABLES :
 * - la base source n'est jamais modifiée : seules des commandes de lecture lui sont envoyées
 *   par le pilote (empreintes, change stream) et mongodump ne fait que lire ;
 * - la seule écriture MongoDB est celle de mongorestore vers la destination (vide) ;
 * - aucune suppression automatique dans MongoDB, même en cas d'échec ou d'annulation :
 *   le rapport liste les collections effectivement présentes dans la destination ;
 * - fichiers `--config` et dossier temporaire supprimés dans un `finally` ; archive
 *   partielle d'un dump interrompu supprimée (fichier créé par l'application).
 */

export const MIGRATION_PHASES = ['preflight', 'fingerprint', 'dump', 'checksum', 'restore', 'verify'] as const;
export type MigrationPhase = (typeof MIGRATION_PHASES)[number];

export const PHASE_LABELS: Readonly<Record<MigrationPhase, string>> = Object.freeze({
  preflight: 'Contrôles préalables',
  fingerprint: 'Empreinte de la source',
  dump: 'Sauvegarde de la source (mongodump)',
  checksum: 'Somme de contrôle de l’archive (SHA-256)',
  restore: 'Restauration dans la destination (mongorestore)',
  verify: 'Vérification',
});

export { DEST_POLL_INTERVAL_MS };
/**
 * Délai maximal d'un `dbHash` sur la source (option `hashSource`) : la commande prend un
 * verrou partagé sur la base source pendant son calcul.
 */
export const SOURCE_DBHASH_MAX_TIME_MS = 60_000;
/** Nombre maximal d'événements de la source journalisés un par un. */
const MAX_LOGGED_EVENTS = 20;

/** Codes d'erreur des migrations (`operation.error.code`). */
export type MigrationErrorCode =
  | 'PLAN_STALE'
  | 'PREFLIGHT_BLOCKED'
  | 'DUMP_FAILED'
  | 'CHECKSUM_FAILED'
  | 'DESTINATION_NOT_EMPTY'
  | 'RESTORE_FAILED'
  | 'VERIFICATION_FAILED'
  | 'SOURCE_UNREACHABLE'
  | 'MIGRATION_FAILED';

export class MigrationError extends ApiError {
  report?: VerificationReport;
  constructor(code: MigrationErrorCode, message: string, status = 409) {
    super(status, code, message);
    this.name = 'MigrationError';
  }
}

export interface ExecutorHooks {
  /** Appelé au début de chaque étape, après la publication de l'événement `phase`. */
  onPhase?(phase: MigrationPhase, opId: string): Promise<void> | void;
  /** Appelé au lancement de chaque outil (tests : arguments réellement passés, `ps`). */
  onToolStart?(tool: ToolKind, args: readonly string[], pid: number): void;
}

export interface ExecutorDeps extends PreflightDeps {
  history(): HistoryStore;
  defaultReadPreference(): ReadPreferenceMode;
  deepVerifier: DeepVerifier | null;
  sampleLimit(): number;
  hooks?: ExecutorHooks;
  pollIntervalMs?: number;
}

export function defaultExecutorDeps(hooks?: ExecutorHooks): ExecutorDeps {
  return {
    ...defaultPreflightDeps(),
    history: () => getRuntime().history(),
    defaultReadPreference: () => getRuntime().settings().readPreference,
    deepVerifier: resolveDeepVerifier(),
    sampleLimit: () => getRuntime().settings().deepCompareSampleLimit,
    ...(hooks ? { hooks } : {}),
  };
}

export interface ExecuteOptions {
  /** Contrôle à blanc accepté par l'utilisateur : son empreinte et ses collections doivent être inchangées. */
  dryRun?: MigrationDryRun;
}

/**
 * Message d'un contrôle préalable en échec : construit à partir du DÉTAIL constaté (le libellé
 * décrit l'attendu, ex. « Destination database is empty », et se lirait à l'envers).
 */
export function preflightFailureMessage(failing: readonly CheckResult[]): string {
  return failedChecksMessage(failing, {
    prefix: 'Échec des contrôles préalables :',
    suffix: 'Rien n’a été écrit.',
    fallback: 'Échec des contrôles préalables.',
  });
}

function isCancellation(err: unknown, signal: AbortSignal): boolean {
  return err instanceof OperationCancelledError || signal.aborted || (err instanceof Error && err.name === 'AbortError');
}

function hasOptionKey(options: Record<string, string>, key: string): boolean {
  return Object.keys(options).some((k) => k.toLowerCase() === key.toLowerCase());
}

async function listDestinationCollections(side: MigrationSide | undefined, db: string): Promise<string[] | null> {
  if (!side?.session) return null;
  try {
    const list = await side.session.client.db(db).listCollections({}, { nameOnly: true }).toArray();
    // Collections internes (`system.views`…) créées par MongoDB : jamais présentées à l'utilisateur.
    return list
      .map((c) => String(c.name))
      .filter((n) => !n.startsWith('system.'))
      .sort();
  } catch {
    return null;
  }
}

/**
 * Exécute la migration. Renvoie le rapport de vérification (enregistré) si tout a réussi.
 * Lève `MigrationError` (code stable) en cas d'échec — y compris `VERIFICATION_FAILED`, le
 * rapport étant alors aussi enregistré et attaché à l'erreur — ou `OperationCancelledError`.
 */
export async function executeMigration(
  planInput: MigrationPlan,
  ctx: OperationContext,
  opts: ExecuteOptions = {},
  deps: ExecutorDeps = defaultExecutorDeps(),
): Promise<VerificationReport> {
  const plan = normalizePlan(planInput);
  const srcDb = plan.source.db;
  const dstDb = plan.destination.db;
  const wanted = selectedCollections(plan);
  const total = MIGRATION_PHASES.length;
  const history = deps.history();

  const checks: CheckResult[] = [];
  const configs: ToolConfigHandle[] = [];
  let sides: MigrationSides | null = null;
  let watcher: SourceWatcher | null = null;
  let watchSummary: WatchSummary | null = null;
  let poller: DestinationPoller | null = null;
  /** Suivi de l'étape en cours (dump ou restore) : son dernier état est persisté à l'arrêt. */
  let activeTracker: ProgressTracker | null = null;
  let restoreTrackerRef: ProgressTracker | null = null;
  let s0: DatabaseFingerprint | null = null;
  let selected: CollectionSummary[] = [];
  /** Archive en cours d'écriture (`.partial`) puis publiée sous son nom final. */
  let archivePath: string | null = null;
  let partialPath: string | null = null;
  let archiveCreated = false;
  let archivePublished = false;
  let destTouched = false;
  let restoreDone = false;
  let currentPhase: MigrationPhase = 'preflight';
  let report: VerificationReport | null = null;
  let failure: unknown = null;
  let loggedEvents = 0;

  const enter = async (phase: MigrationPhase) => {
    ctx.throwIfCancelled();
    currentPhase = phase;
    const index = MIGRATION_PHASES.indexOf(phase);
    ctx.phase(phase, index, total);
    ctx.log('info', 'app', `Étape ${index + 1}/${total} : ${PHASE_LABELS[phase]}.`);
    await deps.hooks?.onPhase?.(phase, ctx.opId);
    ctx.throwIfCancelled();
  };

  const stopWatcher = async (): Promise<WatchSummary | null> => {
    if (watcher && !watchSummary) watchSummary = await watcher.stop();
    return watchSummary;
  };

  const runOneTool = async (
    tool: ToolKind,
    side: MigrationSide,
    executable: string,
    build: (configFile: string) => BuiltToolArgs,
    tracker: ProgressTracker,
  ): Promise<ToolRunResult> => {
    const password = side.secret?.password ?? null;
    const config = await createToolConfigFile(ctx.tmpDir, { uri: buildMongoUri(side.profile, password), password });
    configs.push(config);
    try {
      const args = build(config.path);
      return await runTool({
        executable,
        args,
        signal: ctx.signal,
        secrets: password ? [password] : [],
        sink: ctx,
        tracker,
        onSpawn: (pid) => deps.hooks?.onToolStart?.(tool, args.args, pid),
      });
    } finally {
      await config.dispose();
    }
  };

  try {
    /* 0. Contrôle à blanc rejoué ------------------------------------- */
    await enter('preflight');
    sides = await openMigrationSides(plan, deps);
    const pre = await runPreflightChecks(plan, sides, deps);
    selected = pre.selected;
    if (opts.dryRun) {
      if (pre.report.planHash !== opts.dryRun.planHash) {
        throw new MigrationError('PLAN_STALE', 'Le plan ou ses connexions ont changé depuis la simulation. Lancer une nouvelle simulation.');
      }
      const before = opts.dryRun.collections.map((c) => `${c.source}>${c.target}`).sort().join('\n');
      const now = pre.report.collections.map((c) => `${c.source}>${c.target}`).sort().join('\n');
      if (before !== now) {
        throw new MigrationError('PLAN_STALE', `Les collections de la base source ${q(srcDb)} ont changé depuis la simulation. Lancer une nouvelle simulation.`);
      }
    }
    if (pre.report.blocking) {
      const failing = pre.report.checks.filter((c) => c.status === 'fail');
      for (const c of failing) checks.push(c);
      throw new MigrationError('PREFLIGHT_BLOCKED', preflightFailureMessage(failing));
    }
    const warnings = pre.report.checks.filter((c) => c.status === 'warn');
    for (const w of warnings) ctx.log('warn', 'app', `${w.label} : ${w.detail}`);
    checks.push({
      id: 'execution.preflight',
      label: 'Contrôles préalables rejoués',
      status: 'pass',
      detail: `${plural(pre.report.checks.length, 'contrôle rejoué', 'contrôles rejoués')}, aucun bloquant${warnings.length ? ` (${plural(warnings.length, 'avertissement', 'avertissements')})` : ''}.`,
    });
    const src = sides.source;
    const dst = sides.destination;
    const srcClient = (src.session as NonNullable<MigrationSide['session']>).client;
    const dstClient = (dst.session as NonNullable<MigrationSide['session']>).client;
    const mongodump = pre.tools.mongodump;
    const mongorestore = pre.tools.mongorestore;
    if (!mongodump || !mongorestore) throw new MigrationError('PREFLIGHT_BLOCKED', 'Les outils MongoDB sont absents.');
    const names = selected.map((c) => c.name).sort();

    /* 1. Empreinte S0 et surveillance -------------------------------- */
    await enter('fingerprint');
    watcher = await startSourceWatcher(srcClient, srcDb, {
      topology: src.info?.topology ?? 'unknown',
      serverMajor: src.info?.version.major ?? 0,
      onEvent: (e) => {
        if (++loggedEvents <= MAX_LOGGED_EVENTS) {
          ctx.log('warn', 'app', `Écriture détectée sur la base source ${q(srcDb)} par un autre client : ${e.operationType}${e.coll ? ` sur la collection ${q(e.coll)}` : ''}.`);
        }
      },
    });
    if (watcher.status === 'unavailable') {
      ctx.log('warn', 'app', `Surveillance des écritures sur la base source ${q(srcDb)} indisponible : ${watcher.reason ?? 'raison inconnue'}`);
    } else {
      ctx.log('info', 'app', `Surveillance des écritures sur la base source ${q(srcDb)} démarrée (change stream, lecture seule).`);
    }
    const hashSource = plan.hashSource === true;
    if (hashSource) {
      ctx.log('warn', 'app', `Option activée : dbHash s’exécute sur la source (S0 et S1) ; il peut bloquer brièvement les écritures sur la base source ${q(srcDb)}.`);
    }
    const sourceFingerprintOpts = {
      collections: names,
      dbHash: hashSource,
      dbHashMaxTimeMS: SOURCE_DBHASH_MAX_TIME_MS,
    };
    s0 = await fingerprintDatabase(srcClient, srcDb, { ...sourceFingerprintOpts, signal: ctx.signal });
    ctx.log(
      'info',
      'app',
      `Empreinte S0 de la base source ${q(srcDb)} capturée : ${plural(s0.collections.length, 'collection', 'collections')}, métadonnées, index et nombres exacts de documents ; dbHash ${
        !hashSource ? 'non exécuté sur la source (désactivé par défaut)' : s0.dbHash.available ? 'calculé' : `indisponible (${s0.dbHash.reason ?? 'sans détail'})`
      }.`,
    );

    /* 2. Sauvegarde (mongodump) -------------------------------------- */
    await enter('dump');
    const backupDir = deps.backupDir();
    ensurePrivateDir(backupDir);
    archivePath = path.join(backupDir, `${ctx.opId}${ARCHIVE_SUFFIX}`);
    partialPath = `${archivePath}${PARTIAL_SUFFIX}`;
    if (!isInside(backupDir, archivePath) || !isInside(backupDir, partialPath)) {
      throw new MigrationError('DUMP_FAILED', 'Chemin de sauvegarde invalide.');
    }
    // Création exclusive en 0600 : jamais d'écrasement, l'outil écrit dans ce fichier privé.
    // Nom `.partial` tant que l'archive n'est pas complète et vérifiée : un arrêt brutal ne
    // laisse qu'un fichier reconnu et purgé au démarrage suivant (`sweepPartialArchives`).
    await writePrivateFileExclusive(partialPath, '');
    archiveCreated = true;
    const readPreference = plan.tuning.readPreference ?? deps.defaultReadPreference();
    const passReadPreference =
      !hasOptionKey(src.profile.options, 'readPreference') &&
      (plan.tuning.readPreference !== undefined || readPreference !== 'primary');
    const dumpTracker = new ProgressTracker({
      collections: selected
        .filter((c) => c.type !== 'view')
        .map((c) => ({ ns: `${srcDb}.${c.name}`, docsTotal: c.count, bytesTotal: c.dataSize })),
    });
    activeTracker = dumpTracker;
    // Historique : pendant le dump, l'état par collection est celui de la lecture de la source.
    // Vues exclues : une vue n'a pas de documents et n'est « done » qu'une fois constatée dans la
    // destination (jamais d'après la ligne « done dumping » de mongodump).
    const dumpRecords = new Map(
      selected
        .filter((c) => c.type !== 'view')
        .map((c) => [`${srcDb}.${c.name}`, { sourceNs: `${srcDb}.${c.name}`, targetNs: null, bytes: c.dataSize }]),
    );
    ctx.recordCollections?.((c) => dumpRecords.get(c.ns) ?? null);
    recordViewsPending(null);
    const archiveFinal = archivePath;
    const archivePartial = partialPath;
    const dumpStarted = Date.now();
    const dump = await runOneTool(
      'mongodump',
      src,
      mongodump.path,
      (configFile) =>
        buildDumpArgs({
          configFile,
          archiveFile: archivePartial,
          db: srcDb,
          selection: wanted ? { selected: wanted, available: (pre.sourceCollections ?? []).map((c) => c.name) } : 'all',
          ...(passReadPreference ? { readPreference } : {}),
          ...(plan.tuning.numParallelCollections ? { numParallelCollections: plan.tuning.numParallelCollections } : {}),
        }),
      dumpTracker,
    );
    if (dump.outcome === 'cancelled' || ctx.signal.aborted) throw new OperationCancelledError();
    if (dump.outcome !== 'succeeded') throw new MigrationError('DUMP_FAILED', redact(`Échec de mongodump : ${dump.lastError ?? 'erreur inconnue'}`));
    ensurePrivateFile(archivePartial);
    ctx.progress(dumpTracker.snapshot());
    checks.push({
      id: 'execution.dump',
      label: 'Archive de sauvegarde',
      status: 'pass',
      detail: `mongodump a sauvegardé la base ${q(srcDb)} en ${Math.round((Date.now() - dumpStarted) / 1000)} s.`,
    });

    /* 3. Empreinte de l'archive -------------------------------------- */
    await enter('checksum');
    let sha256: string;
    try {
      sha256 = await sha256File(archivePartial, ctx.signal);
    } catch (err) {
      if (isCancellation(err, ctx.signal)) throw new OperationCancelledError();
      throw new MigrationError('CHECKSUM_FAILED', 'La somme de contrôle SHA-256 de l’archive n’a pas pu être calculée.');
    }
    const sizeBytes = (await fs.promises.stat(/*turbopackIgnore: true*/ archivePartial)).size;
    if (sizeBytes === 0) throw new MigrationError('DUMP_FAILED', `mongodump a produit une archive vide pour la base ${q(srcDb)}.`);
    ctx.throwIfCancelled();
    // Publication atomique : le nom final n'existe qu'une fois l'archive complète et son
    // empreinte calculée (jamais d'écrasement d'un fichier existant).
    if (fs.existsSync(/*turbopackIgnore: true*/ archiveFinal)) throw new MigrationError('DUMP_FAILED', 'Une archive de sauvegarde portant ce nom existe déjà.');
    await fs.promises.rename(archivePartial, archiveFinal);
    archivePublished = true;
    const archive = archiveFinal;
    const record: BackupRecord = {
      id: randomUUID(),
      opId: ctx.opId,
      connectionId: plan.source.connectionId,
      db: srcDb,
      collections: wanted ?? 'all',
      filePath: archive,
      sizeBytes,
      sha256,
      gzip: true,
      createdAt: new Date().toISOString(),
      durationMs: dump.durationMs,
      origin: 'migration',
      toolVersion: mongodump.version,
      ...(src.info ? { serverVersion: src.info.version.raw } : {}),
      status: 'ok',
    };
    history.backups.create(record);
    ctx.log('info', 'app', `Archive de sauvegarde de la base ${q(srcDb)} enregistrée (${formatBytes(sizeBytes)}, SHA-256 ${sha256}).`);
    checks.push({
      id: 'execution.backup',
      label: 'Sauvegarde enregistrée',
      status: 'pass',
      detail: `Archive de ${formatBytes(sizeBytes)} conservée dans le dossier des sauvegardes (SHA-256 ${sha256.slice(0, 16)}…).`,
    });

    /* 4. Restauration ------------------------------------------------- */
    await enter('restore');
    // Destination revérifiée vide juste avant d'écrire (TOCTOU).
    const recheck = await destinationEmptyCheck(dstClient, dstDb);
    if (recheck.status !== 'pass') {
      checks.push(recheck);
      throw new MigrationError('DESTINATION_NOT_EMPTY', `La base de destination ${q(dstDb)} n’est plus vide : rien n’a été écrit.`);
    }
    ctx.throwIfCancelled();
    destTouched = true;
    ctx.setDestState('partial');
    // Total = dataSize mesurés au contrôle à blanc ; mesures : lignes `ns  133MB` de
    // mongorestore (espaces de noms de la DESTINATION) et sondage de la destination.
    const restoreTracker = new ProgressTracker({
      bytesTotal: pre.report.estimatedBytes > 0 ? pre.report.estimatedBytes : null,
      collections: selected
        .filter((c) => c.type !== 'view')
        .map((c) => ({ ns: `${dstDb}.${c.name}`, docsTotal: c.count, bytesTotal: c.dataSize })),
    });
    activeTracker = restoreTracker;
    restoreTrackerRef = restoreTracker;
    // Vues exclues : leur état « done » ne vient que du succès final (voir ci-dessous).
    const restoreRecords = new Map(
      selected
        .filter((c) => c.type !== 'view')
        .map((c) => [`${dstDb}.${c.name}`, { sourceNs: `${srcDb}.${c.name}`, targetNs: `${dstDb}.${c.name}`, bytes: c.dataSize }]),
    );
    ctx.recordCollections?.((c) => restoreRecords.get(c.ns) ?? null);
    // Vues : sans progression de l'outil. « pending » jusqu'au succès final ou, à l'arrêt, à
    // l'état constaté dans la destination (recordViewsState).
    recordViewsPending(dstDb);
    ctx.progress(restoreTracker.snapshot());
    poller = startDestinationPoller({
      client: dstClient,
      db: dstDb,
      collections: selected
        .filter((c) => c.type !== 'view')
        .map((c) => ({ name: c.name, timeseries: c.type === 'timeseries' })),
      tracker: restoreTracker,
      onSample: () => ctx.progress(restoreTracker.snapshot()),
      intervalMs: deps.pollIntervalMs ?? DEST_POLL_INTERVAL_MS,
    });
    const restoreStarted = Date.now();
    const restore = await runOneTool(
      'mongorestore',
      dst,
      mongorestore.path,
      (configFile) =>
        buildRestoreArgs({
          configFile,
          archiveFile: archive,
          sourceDb: srcDb,
          targetDb: dstDb,
          collections: wanted ?? 'all',
          writeConcern: dst.info?.topology === 'standalone' ? 'w1' : 'majority',
          ...(plan.tuning.numInsertionWorkersPerCollection
            ? { numInsertionWorkersPerCollection: plan.tuning.numInsertionWorkersPerCollection }
            : {}),
        }),
      restoreTracker,
    );
    await poller.stop();
    poller = null;
    if (restore.outcome === 'cancelled' || ctx.signal.aborted) throw new OperationCancelledError();
    if (restore.outcome !== 'succeeded') {
      throw new MigrationError('RESTORE_FAILED', redact(`Échec de mongorestore : ${restore.lastError ?? 'erreur inconnue'}`));
    }
    restoreDone = true;
    ctx.setDestState('complete');
    const restoredSnapshot = restoreTracker.snapshot();
    ctx.progress(restoredSnapshot);
    // Volume transféré, enregistré tel quel (tableau de bord) : la progression n'est persistée
    // que toutes les 2 s et les outils n'écrivent rien sur une copie courte. Documents : bilan
    // de mongorestore, à défaut comptes exacts du contrôle à blanc ; octets : données BSON
    // mesurées (dataSize du contrôle à blanc), ou davantage si l'outil en a annoncé plus.
    try {
      const docsDone =
        restore.summary?.restored ??
        selected.filter((c) => c.type !== 'view').reduce((sum, c) => sum + (c.count ?? 0), 0);
      const bytesDone = Math.max(restoredSnapshot.bytesDone, pre.report.estimatedBytes);
      history.operations.update(ctx.opId, { docsDone, bytesDone });
    } catch {
      /* historique facultatif */
    }
    try {
      history.operations.upsertCollections(
        ctx.opId,
        selected.map((c) => {
          const done = restore.collections.find((r) => r.ns === `${dstDb}.${c.name}`);
          return {
            sourceNs: `${srcDb}.${c.name}`,
            targetNs: `${dstDb}.${c.name}`,
            docsTotal: c.count,
            docsDone: done?.docs ?? 0,
            bytes: c.dataSize,
            status: 'done' as const,
          };
        }),
      );
    } catch {
      /* historique facultatif */
    }
    checks.push({
      id: 'execution.restore',
      label: 'Restauration',
      status: 'pass',
      detail: `mongorestore a restauré dans la base ${q(dstDb)} en ${Math.round((Date.now() - restoreStarted) / 1000)} s${restore.summary ? ` (${plural(restore.summary.restored, 'document restauré', 'documents restaurés')}, ${plural(restore.summary.failed, 'en échec', 'en échec')})` : ''}.`,
    });

    /* 5. Vérification ------------------------------------------------- */
    await enter('verify');
    const [s1, d] = await Promise.all([
      fingerprintDatabase(srcClient, srcDb, { ...sourceFingerprintOpts, signal: ctx.signal }),
      fingerprintDatabase(dstClient, dstDb, { collections: 'all', signal: ctx.signal, dbHash: false }),
    ]);
    const quick = quickVerificationChecks({ source: s1, destination: d, expected: names, sourceAtStart: s0 });
    const content = await contentVerificationChecks(
      plan.verify,
      deps.deepVerifier,
      {
        a: { connectionId: plan.source.connectionId, db: srcDb, ...(wanted ? { collections: wanted } : {}) },
        b: { connectionId: plan.destination.connectionId, db: dstDb, ...(wanted ? { collections: wanted } : {}) },
        level: plan.verify,
        fieldPaths: false,
        sampleLimit: deps.sampleLimit(),
      },
      ctx,
    );
    const summary = await stopWatcher();
    const relevant = watcher ? watcher.relevantCount(new Set(names)) : 0;
    const verdict = sourceVerdict({ diff: compareFingerprints(s0, s1), watch: summary, relevantEvents: relevant, sourceDb: srcDb });
    if (verdict.verdict === 'changed') ctx.warn('SOURCE_WRITES_DETECTED', verdict.check.detail);
    const all = [...checks, ...quick, ...content.checks, verdict.check];
    report = {
      opId: ctx.opId,
      result: overallResult(all),
      checks: all,
      sourceUnchanged: verdict.verdict,
      ...(content.report ? { deep: content.report } : {}),
    };
    ctx.log(report.result === 'passed' ? 'info' : 'error', 'app', `Vérification ${report.result === 'passed' ? 'réussie' : report.result === 'failed' ? 'échouée' : 'non effectuée'}.`);
  } catch (err) {
    failure = err;
  }

  try {
    if (failure !== null) {
      await persistStoppedProgress();
      report = await failureReport();
    }
    if (report) {
      try {
        history.reports.create({ opId: ctx.opId, kind: 'verification', result: report.result, report });
      } catch (err) {
        ctx.log('error', 'app', `Le rapport de vérification n’a pas pu être enregistré : ${redactError(err)}`);
      }
    }
  } finally {
    await cleanup();
  }

  if (failure !== null) {
    if (isCancellation(failure, ctx.signal)) {
      throw new OperationCancelledError(
        isShutdownAbort(ctx.signal) ? 'Migration interrompue : arrêt de l’application.' : 'Migration annulée.',
      );
    }
    const err =
      failure instanceof MigrationError
        ? failure
        : new MigrationError('MIGRATION_FAILED', `La migration a échoué pendant l’étape « ${PHASE_LABELS[currentPhase]} » : ${redactErrorMessage(failure)}`);
    if (report) err.report = report;
    ctx.log('error', 'app', err.message);
    throw err;
  }
  const final = report as VerificationReport;
  if (final.result === 'failed') {
    const failing = final.checks.filter((c) => c.status === 'fail');
    const sourceOnly = failing.length > 0 && failing.every((c) => c.id === 'source.unchanged');
    const err = new MigrationError(
      'VERIFICATION_FAILED',
      sourceOnly
        ? `La copie a été faite, mais des écritures ont été détectées sur la base source ${q(srcDb)} pendant la migration : la copie reflète la source au moment de la sauvegarde, pas son état actuel. Relancer pendant une fenêtre de maintenance. Voir le rapport.`
        : final.sourceUnchanged === 'changed'
          ? `La copie dans la base ${q(dstDb)} a été faite mais la vérification a trouvé des différences, et des écritures ont été détectées sur la base source ${q(srcDb)} pendant la migration : voir le rapport.`
          : `La copie dans la base ${q(dstDb)} a été faite mais la vérification a trouvé des différences : voir le rapport.`,
    );
    err.report = final;
    throw err;
  }
  return final;

  /* ---------------------------------------------------------------- */

  /**
   * Arrêt (échec ou annulation) : dernier état RÉEL de l'étape en cours publié et persisté
   * (compteurs et collections), pour qu'il reste lisible après rechargement. Pendant le
   * restore, une dernière mesure de la destination est prise une fois l'outil arrêté.
   */
  async function persistStoppedProgress(): Promise<void> {
    if (!activeTracker) return;
    try {
      await poller?.stop();
      poller = null;
      // Arrêt pendant le restore (outil déjà arrêté) : dernière mesure de la destination.
      if (destTouched && !restoreDone && activeTracker === restoreTrackerRef && sides?.destination.session) {
        await finalDestinationSample(activeTracker, sides.destination.session.client);
      }
      ctx.progress(activeTracker.snapshot());
    } catch {
      /* mesure facultative */
    }
    ctx.persistProgress?.();
    // Vues (sans progression de l'outil) : état constaté dans la destination, jamais supposé.
    if (destTouched && !restoreDone) await recordViewsState();
  }

  /** Lignes des vues à « pending » (aucun document ; cible connue seulement à la restauration). */
  function recordViewsPending(targetDb: string | null): void {
    const views = selected.filter((c) => c.type === 'view');
    if (views.length === 0) return;
    try {
      history.operations.upsertCollections(
        ctx.opId,
        views.map((c) => ({
          sourceNs: `${srcDb}.${c.name}`,
          targetNs: targetDb === null ? null : `${targetDb}.${c.name}`,
          docsTotal: c.count,
          docsDone: 0,
          bytes: c.dataSize,
          status: 'pending' as const,
        })),
      );
    } catch {
      /* historique facultatif */
    }
  }

  /** Vue présente dans la destination : « done » ; absente : « pending » ; illisible : inchangé. */
  async function recordViewsState(): Promise<void> {
    const views = selected.filter((c) => c.type === 'view');
    if (views.length === 0) return;
    const present = await listDestinationCollections(sides?.destination, dstDb);
    if (present === null) return;
    try {
      history.operations.upsertCollections(
        ctx.opId,
        views.map((c) => ({
          sourceNs: `${srcDb}.${c.name}`,
          targetNs: `${dstDb}.${c.name}`,
          docsTotal: c.count,
          docsDone: 0,
          bytes: c.dataSize,
          status: present.includes(c.name) ? ('done' as const) : ('pending' as const),
        })),
      );
    } catch {
      /* historique facultatif */
    }
  }

  async function finalDestinationSample(tracker: ProgressTracker, client: NonNullable<MigrationSide['session']>['client']): Promise<void> {
    for (const c of selected) {
      if (c.type === 'view' || c.type === 'timeseries') continue;
      const m = await measureDestinationCollection(client, dstDb, c.name).catch(() => null);
      if (!m) continue;
      const ns = `${dstDb}.${c.name}`;
      if (m.count !== null && m.count > 0) tracker.updateCollection(ns, { docsDone: m.count });
      if (m.size !== null && m.size > 0) tracker.setCollectionBytes(ns, m.size);
    }
  }

  async function failureReport(): Promise<VerificationReport> {
    const cancelled = isCancellation(failure, ctx.signal);
    const shutdown = cancelled && isShutdownAbort(ctx.signal);
    const out: CheckResult[] = [...checks];
    out.push({
      id: 'execution.outcome',
      label: shutdown ? 'Migration interrompue (arrêt de l’application)' : cancelled ? 'Migration annulée' : 'Migration échouée',
      status: cancelled ? 'skipped' : 'fail',
      detail: shutdown
        ? `Interrompue pendant l’étape « ${PHASE_LABELS[currentPhase]} » : l’application a été arrêtée. Ce n’est pas une annulation par l’utilisateur ; la migration ne sera pas reprise.`
        : cancelled
          ? `Annulée pendant l’étape « ${PHASE_LABELS[currentPhase]} ».`
          : `Échec pendant l’étape « ${PHASE_LABELS[currentPhase]} » : ${failure instanceof MigrationError ? failure.message : redactErrorMessage(failure)}`,
    });
    // Destination : état exact, collections effectivement présentes, aucune suppression.
    if (destTouched && !restoreDone) {
      const present = await listDestinationCollections(sides?.destination, dstDb);
      const list = present === null ? 'liste impossible à lire' : present.length === 0 ? 'aucune' : present.map(q).join(', ');
      const message = `La base de destination ${q(dstDb)} est restée partielle et n’a PAS été supprimée. Collections présentes : ${list}. La contrôler, puis la supprimer manuellement avant une nouvelle tentative.`;
      out.push({ id: 'destination.state', label: 'État de la destination', status: 'warn', detail: message });
      ctx.warn('PARTIAL_DESTINATION', message);
    } else if (restoreDone) {
      out.push({ id: 'destination.state', label: 'État de la destination', status: 'pass', detail: `La restauration dans la base ${q(dstDb)} est terminée.` });
    } else {
      out.push({ id: 'destination.state', label: 'État de la destination', status: 'pass', detail: `La base de destination ${q(dstDb)} n’a pas été modifiée.` });
    }
    // Archive non publiée (`.partial`) : supprimée (fichier créé par l'application, sans enregistrement).
    if (archiveCreated && !archivePublished && partialPath) {
      await fs.promises.rm(partialPath, { force: true }).catch(() => {});
      out.push({ id: 'execution.archive', label: 'Archive de sauvegarde', status: 'skipped', detail: `L’archive incomplète de la base ${q(srcDb)} a été supprimée.` });
    }
    // Source : S1 comparée à S0 (meilleur effort, sans signal d'annulation). Arrêt avant S0 et
    // la surveillance : rien n'a été surveillé, le rapport le dit (pas « non vérifiable »).
    let verdict: ReturnType<typeof sourceVerdict>;
    if (!s0 && !watcher) {
      verdict = sourceNotMonitoredCheck();
    } else {
      let diff = null;
      if (s0 && sides?.source.session && !shutdown) {
        try {
          const s1 = await fingerprintDatabase(sides.source.session.client, srcDb, {
            collections: s0.collections.map((c) => c.name),
            dbHash: plan.hashSource === true,
            dbHashMaxTimeMS: SOURCE_DBHASH_MAX_TIME_MS,
          });
          diff = compareFingerprints(s0, s1);
        } catch {
          diff = null;
        }
      }
      const summary = await stopWatcher().catch(() => null);
      const relevant = watcher ? watcher.relevantCount(new Set(selected.map((c) => c.name))) : 0;
      verdict = sourceVerdict({ diff, watch: summary, relevantEvents: relevant, sourceDb: srcDb });
    }
    if (verdict.verdict === 'changed') ctx.warn('SOURCE_WRITES_DETECTED', verdict.check.detail);
    out.push(verdict.check);
    out.push({
      id: 'verify.quick',
      label: 'Vérification',
      status: 'skipped',
      detail: 'Non effectuée : la migration ne s’est pas terminée.',
    });
    return { opId: ctx.opId, result: 'not_run', checks: out, sourceUnchanged: verdict.verdict };
  }

  async function cleanup(): Promise<void> {
    for (const c of configs) await c.dispose();
    await poller?.stop().catch(() => {});
    await stopWatcher().catch(() => null);
    await sides?.close().catch(() => {});
    await removeOpTmpDir(ctx.opId).catch(() => {});
  }
}
