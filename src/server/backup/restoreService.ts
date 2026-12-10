import crypto from 'node:crypto';
import { BSON, type Document, type MongoClient } from 'mongodb';
import { getEngine, getProfileOr404, withConnectionSession } from '../engines/registry';
import { measureDestinationCollection, startDestinationPoller } from '../engines/mongodb/destinationPoller';
import { transportCheck } from '../engines/mongodb/transport';
import { parseServerVersion } from '../engines/mongodb/versions';
import { ApiError, notFound } from '../http/apiErrors';
import { connectionFingerprintFields, DRY_RUN_MAX_AGE_MS } from '../migration/planner';
import { isShutdownAbort, lockKey, OperationCancelledError, type RunHandle } from '../operations/registry';
import { ProgressTracker } from '../operations/progress';
import { buildRestoreArgs } from '../process/argBuilder';
import { runTool } from '../process/runner';
import { createToolConfigFile, type ToolConfigHandle } from '../process/toolConfigFile';
import { getRuntime } from '../runtime';
import { failedChecksMessage } from '../reports/checkMessages';
import { redactErrorMessage } from '../security/redact';
import { UNKNOWN_FREE_DISK } from '../types';
import { findServerJsOperators, toolSafeCollectionName } from '../validation/toolNames';
import type {
  OperationContext,
  BackupRecord,
  ConnectionProfile,
  CheckResult,
  CompareLevel,
  DryRunCollection,
  DryRunReport,
  RestoreExpectation,
  RestoreRequest,
  ServerVersion,
  VerificationReport,
} from '../types';
import { inspectArchive, MultisetDigest, type ArchiveInspection, type ArchiveNamespace } from './archiveInspect';
import { existingForKey, getBackupOr404, type StartResult } from './backupService';
import { formatBytes, listNames, plural, q } from '../text/fr';
import { sha256File } from './checksum';
import { createManagedContext, type ManagedContext } from './opContext';
import {
  apiError,
  backupDir,
  freeBytes,
  rememberInspection,
  resolveKnownBackupFile,
  serverLockKey,
  toolUriFor,
  toolsCheck,
} from './shared';

/**
 * Restauration d'une archive vers une NOUVELLE base (vide), mêmes garde-fous que la migration :
 * - contrôle à blanc enregistré (`DryRunReport` + `planHash`), puis exécution exigeant
 *   `dryRunId`, `planHash` et la saisie du nom de la base de destination ; l'empreinte couvre
 *   aussi le profil de connexion de destination (hôtes, compte, TLS…) : un profil modifié
 *   après le contrôle à blanc rend le plan périmé (409 `PLAN_STALE`) ; contrôle à blanc
 *   valable 24 h (409 `DRY_RUN_EXPIRED`), comme la migration ;
 * - espaces de noms de l'archive soumis aux règles de la migration : `system.*` (ex.
 *   `system.js`, fonctions JavaScript stockées, que mongorestore 100.16.1 restaure sinon) et
 *   noms non représentables JAMAIS restaurés ; JavaScript côté serveur dans les vues ou
 *   validateurs (`$function`, `$where`, `$accumulator`) signalé (`warn`) ;
 * - jamais `--drop` (liste blanche d'argBuilder), destination vide revérifiée juste avant
 *   l'écriture, droits d'écriture vérifiés, outils présents, intégrité de l'archive (SHA-256
 *   + inspection) revérifiée, verrou EXCLUSIF sur la base de destination ;
 * - `destState` : `untouched` → `partial` (juste avant mongorestore) → `complete` ;
 * - en cas d'échec ou d'annulation : AUCUNE suppression dans MongoDB, la destination est
 *   signalée partielle et le rapport liste les collections créées ;
 * - rapport de vérification : comptes, index, options, et en `hash` / `deep` une empreinte
 *   de contenu, comparés à ce que contient l'archive.
 */

export interface RestoreDryRunReport extends DryRunReport {
  operation: 'restore';
  request: RestoreRequest;
  backupId: string;
  backupSha256: string;
  destination: { connectionId: string; db: string };
  /** Collections retenues (noms dans l'archive). */
  selectedCollections: string[];
}

const PLAN_VERSION = 2;

export function planHashOf(req: RestoreRequest, sha256: string, selected: string[], destination: ConnectionProfile): string {
  const payload = {
    v: PLAN_VERSION,
    kind: 'restore',
    // Serveur et compte réellement utilisés (jamais de secret) : cf. migration/planner.ts.
    destinationConnection: connectionFingerprintFields(destination),
    backupId: req.backupId,
    sha256,
    archiveDb: req.archiveDb,
    collections: [...selected].sort(),
    destination: { connectionId: req.destination.connectionId, db: req.destination.db },
    verify: req.verify,
    tuning: { numInsertionWorkersPerCollection: req.tuning.numInsertionWorkersPerCollection ?? null },
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function check(id: string, label: string, status: CheckResult['status'], detail: string): CheckResult {
  return { id, label, status, detail };
}

/** Compatibilité de versions (règles de l'architecture F), libellés en français. */
function versionChecks(source: ServerVersion | null, dest: ServerVersion, hasTimeseries: boolean): CheckResult[] {
  const out: CheckResult[] = [];
  if (!source) {
    out.push(check('version.major', 'Version du serveur de destination', 'warn', `Version du serveur de l’archive inconnue ; destination : ${dest.raw}.`));
  } else if (dest.major < source.major) {
    out.push(
      check('version.major', 'Version du serveur de destination', 'fail', `La destination (${dest.raw}) a une version majeure inférieure à celle de la source de l’archive (${source.raw}).`),
    );
  } else if (dest.major - source.major > 1) {
    out.push(check('version.major', 'Version du serveur de destination', 'warn', `Plus d’une version majeure d’écart (${source.raw} → ${dest.raw}).`));
  } else {
    out.push(check('version.major', 'Version du serveur de destination', 'pass', `${source.raw} → ${dest.raw}.`));
  }
  if (hasTimeseries) {
    const ok = dest.major >= 5;
    out.push(
      check(
        'version.timeseries',
        'Collections de séries temporelles',
        ok ? 'pass' : 'fail',
        ok
          ? 'La destination prend en charge les collections de séries temporelles.'
          : `Les collections de séries temporelles exigent MongoDB 5.0 ou ultérieur (destination : ${dest.raw}).`,
      ),
    );
  }
  return out;
}

function safeParseVersion(raw: string | null): ServerVersion | null {
  if (!raw) return null;
  try {
    return parseServerVersion(raw);
  } catch {
    return null;
  }
}

interface PreflightOutcome {
  report: RestoreDryRunReport;
  record: BackupRecord;
  file: string | null;
  inspection: ArchiveInspection | null;
  selected: ArchiveNamespace[];
  /** Espaces de noms de la base demandée jamais restaurés (`system.*`, noms non représentables). */
  excluded: ArchiveNamespace[];
  destTopology: string | null;
}

/**
 * Contrôle à blanc complet (lecture seule) : archive (présence, SHA-256, inspection),
 * contenu demandé, destination (joignable, vide, droits, version), outils.
 */
async function computePreflight(req: RestoreRequest, opts: { digest?: boolean; signal?: AbortSignal } = {}): Promise<PreflightOutcome> {
  const record = getBackupOr404(req.backupId);
  const destProfile = getProfileOr404(req.destination.connectionId);
  const checks: CheckResult[] = [];
  const repo = getRuntime().history().backups;

  const tools = await toolsCheck(['mongorestore']);
  checks.push(
    tools.ok
      ? check('tools', 'Outils MongoDB', 'pass', `mongorestore ${tools.tools.mongorestore?.version ?? ''} trouvé.`.replace('  ', ' '))
      : check('tools', 'Outils MongoDB', 'fail', 'mongorestore est absent ou trop ancien (100.9 ou ultérieur requis). Installer les outils MongoDB ou indiquer leur dossier dans Réglages > Dossier des outils MongoDB.'),
  );

  // Archive
  let file: string | null = null;
  let inspection: ArchiveInspection | null = null;
  let sha256 = record.sha256;
  try {
    file = await resolveKnownBackupFile(record);
  } catch (err) {
    checks.push(check('backup.file', 'Fichier de sauvegarde', 'fail', err instanceof ApiError ? err.message : 'Le fichier de sauvegarde ne peut pas être utilisé.'));
  }
  if (file === null && !checks.some((c) => c.id === 'backup.file')) {
    repo.setStatus(record.id, 'missing');
    checks.push(check('backup.file', 'Fichier de sauvegarde', 'fail', `Le fichier d’archive de la sauvegarde de la base ${q(record.db)} est absent.`));
  } else if (file !== null) {
    checks.push(check('backup.file', 'Fichier de sauvegarde', 'pass', `Archive de la base ${q(record.db)} présente (${formatBytes(record.sizeBytes)}).`));
    const actual = await sha256File(file, opts.signal);
    inspection = await inspectArchive(file, { signal: opts.signal, digest: opts.digest === true });
    const match = actual === record.sha256;
    if (match && inspection.ok) {
      rememberInspection(record, inspection);
      if (record.status !== 'ok') repo.setStatus(record.id, 'ok');
      checks.push(check('backup.integrity', 'Intégrité de l’archive', 'pass', 'La somme de contrôle SHA-256 correspond et la structure de l’archive est valide.'));
    } else {
      repo.setStatus(record.id, 'corrupted');
      const why = [!match ? 'La somme de contrôle SHA-256 ne correspond pas à la valeur enregistrée.' : '', ...inspection.problems].filter(Boolean).join(' ');
      checks.push(check('backup.integrity', 'Intégrité de l’archive', 'fail', why || 'L’archive est endommagée.'));
      sha256 = actual;
    }
  }

  // Contenu demandé
  let selected: ArchiveNamespace[] = [];
  let excluded: ArchiveNamespace[] = [];
  const integrityOk = checks.some((c) => c.id === 'backup.integrity' && c.status === 'pass');
  if (inspection && integrityOk) {
    const inArchiveDb = inspection.namespaces.filter((n) => n.db === req.archiveDb);
    // Mêmes règles que la migration : jamais de `system.*`, jamais de nom non représentable.
    excluded = inArchiveDb.filter((n) => !toolSafeCollectionName(n.collection, req.archiveDb));
    const inDb = inArchiveDb.filter((n) => toolSafeCollectionName(n.collection, req.archiveDb));
    if (excluded.length > 0) {
      const names = excluded.slice(0, 10).map((n) => q(n.collection)).join(', ');
      const more = excluded.length > 10 ? ` et ${plural(excluded.length - 10, 'autre', 'autres')}` : '';
      checks.push(
        check(
          'archive.namespaces',
          'Espaces de noms non pris en charge',
          'warn',
          `Jamais restaurés (base ${q(req.archiveDb)}) : ${names}${more}. Les collections système (comme system.js, JavaScript stocké côté serveur) et les noms que les outils MongoDB ne savent pas représenter sont ignorés.`,
        ),
      );
    }
    if (inDb.length === 0) {
      checks.push(
        check('archive.database', 'Base dans l’archive', 'fail', `L’archive ne contient pas la base ${q(req.archiveDb)} (trouvées : ${inspection.databases.join(', ') || 'aucune'}).`),
      );
    } else {
      checks.push(check('archive.database', 'Base dans l’archive', 'pass', `${q(req.archiveDb)} : ${plural(inDb.length, 'espace de noms', 'espaces de noms')}.`));
      if (req.collections === 'all') {
        selected = inDb;
        checks.push(check('archive.collections', 'Collections sélectionnées', 'pass', inDb.length < 2 ? `${plural(inDb.length, 'collection ou vue', 'collections ou vues')} de la base ${q(req.archiveDb)}.` : `Les ${inDb.length} collections et vues de la base ${q(req.archiveDb)}.`));
      } else {
        const byName = new Map(inDb.map((n) => [n.collection, n]));
        const missing = req.collections.filter((c) => !byName.has(c));
        selected = req.collections.map((c) => byName.get(c)).filter((n): n is ArchiveNamespace => n !== undefined);
        checks.push(
          missing.length > 0
            ? check('archive.collections', 'Collections sélectionnées', 'fail', `Introuvables dans la base ${q(req.archiveDb)} de l’archive : ${listNames(missing, 20)}.`)
            : check('archive.collections', 'Collections sélectionnées', 'pass', `${plural(selected.length, 'collection sélectionnée', 'collections sélectionnées')} dans la base ${q(req.archiveDb)}.`),
        );
      }
    }
  } else {
    checks.push(check('archive.database', 'Base dans l’archive', 'skipped', 'Non effectué : l’intégrité de l’archive n’est pas confirmée.'));
  }

  // Destination
  let destVersion = 'unknown';
  let destTopology: string | null = null;
  try {
    const dest = await withConnectionSession(req.destination.connectionId, async (session) => {
      const [info, empty, priv] = await Promise.all([
        session.serverInfo(),
        session.isDatabaseEmpty(req.destination.db),
        session.checkPrivileges(req.destination.db, 'write'),
      ]);
      return { info, empty, priv };
    });
    destVersion = dest.info.version.raw;
    destTopology = dest.info.topology;
    checks.push(check('destination.connection', 'Serveur de destination', 'pass', `Joignable, MongoDB ${destVersion} (${destTopology}).`));
    checks.push(
      dest.empty
        ? check('destination.empty', 'Base de destination nouvelle et vide', 'pass', `La base ${q(req.destination.db)} ne contient aucune collection.`)
        : check(
            'destination.empty',
            'Base de destination nouvelle et vide',
            'fail',
            `La base ${q(req.destination.db)} contient déjà des collections ou des vues. Une restauration n’écrit que dans une base nouvelle et vide.`,
          ),
    );
    const p = dest.priv;
    const missingTxt = p.missing.length > 0 ? ` Manquants : ${p.missing.join(', ')}.` : '';
    checks.push(
      check(
        'destination.privileges',
        'Droits d’écriture sur la destination',
        p.status === 'pass' ? 'pass' : p.status === 'fail' ? 'fail' : 'warn',
        p.status === 'pass'
          ? `Droits suffisants sur la base ${q(req.destination.db)} (insert, createCollection, createIndex, bypassDocumentValidation).`
          : !p.readable
            ? `Les droits sur la base ${q(req.destination.db)} n’ont pas pu être lus sur ce serveur ; MongoDB les appliquera pendant la restauration.`
            : `Droits insuffisants ou partiels sur la base ${q(req.destination.db)}.${missingTxt} Le rôle readWrite seul n’inclut pas bypassDocumentValidation : ajouter dbAdmin ou restore.`,
      ),
    );
    const transport = transportCheck('destination', destProfile);
    if (transport) checks.push(transport);
    const hasTs = selected.some((n) => n.type === 'timeseries');
    checks.push(...versionChecks(safeParseVersion(inspection?.serverVersion ?? null), dest.info.version, hasTs));
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    checks.push(check('destination.connection', 'Serveur de destination', 'fail', `Destination injoignable : ${redactErrorMessage(err)}`));
  }

  // JavaScript exécuté côté serveur par des vues ou des validateurs de l'archive.
  const withJs = selected
    .map((n) => ({ n, ops: findServerJsOperators(n.type === 'view' ? { viewOn: n.options.viewOn, pipeline: n.options.pipeline } : n.options.validator) }))
    .filter((x) => x.ops.length > 0);
  if (withJs.length > 0) {
    const ops = [...new Set(withJs.flatMap((x) => x.ops))].sort().join(', ');
    const names = withJs.slice(0, 10).map((x) => q(x.n.collection)).join(', ');
    const more = withJs.length > 10 ? ` et ${plural(withJs.length - 10, 'autre', 'autres')}` : '';
    checks.push(
      check(
        'archive.serverJavaScript',
        'JavaScript exécuté côté serveur',
        'warn',
        `Des vues ou des validateurs exécutent du JavaScript côté serveur (${ops}) : ${names}${more}. Ce code s’exécutera sur le serveur de destination ; ne restaurer que des archives de confiance.`,
      ),
    );
  }

  checks.push(
    check('policy.noDrop', 'Aucune donnée existante supprimée', 'pass', `mongorestore s’exécute sans --drop, uniquement dans une base vide (${q(req.destination.db)}) ; rien n’est supprimé en cas d’échec.`),
  );

  const collections: DryRunCollection[] = selected.map((n) => ({
    source: `${n.db}.${n.collection}`,
    target: `${req.destination.db}.${n.collection}`,
    count: n.documents,
    dataSize: n.bsonBytes,
    indexes: n.indexes.length,
    type: n.type,
  }));
  const selectedNames = selected.map((n) => n.collection);
  const report: RestoreDryRunReport = {
    id: crypto.randomUUID(),
    planHash: planHashOf(req, sha256, selectedNames, destProfile),
    checks,
    blocking: checks.some((c) => c.status === 'fail'),
    collections,
    estimatedBytes: collections.reduce((s, c) => s + c.dataSize, 0),
    freeDiskBytes: (await freeBytes(backupDir())) ?? UNKNOWN_FREE_DISK,
    sourceVersion: inspection?.serverVersion ?? record.serverVersion ?? 'unknown',
    destVersion,
    toolsVersion: tools.tools.mongorestore?.version ?? 'unknown',
    createdAt: new Date().toISOString(),
    operation: 'restore',
    request: req,
    backupId: record.id,
    backupSha256: sha256,
    destination: { connectionId: req.destination.connectionId, db: req.destination.db },
    selectedCollections: selectedNames,
  };
  return { report, record, file, inspection, selected, excluded, destTopology };
}

/** POST /api/restores/dry-run : contrôle à blanc enregistré (rapport `dryrun`). */
export async function restoreDryRun(req: RestoreRequest): Promise<RestoreDryRunReport> {
  const { report } = await computePreflight(req);
  getRuntime()
    .history()
    .reports.create({ id: report.id, kind: 'dryrun', result: report.blocking ? 'blocked' : 'ready', planHash: report.planHash, report });
  return report;
}

function loadDryRun(id: string): RestoreDryRunReport {
  const parsed = getRuntime().history().reports.getParsed<RestoreDryRunReport>(id);
  if (!parsed || parsed.meta.kind !== 'dryrun' || parsed.report?.operation !== 'restore') {
    throw notFound('Rapport de simulation de restauration introuvable.');
  }
  return parsed.report;
}

export interface RestoreStartInput {
  dryRunId: string;
  planHash: string;
  confirmation: string;
}

/** POST /api/restores : exige un contrôle à blanc non bloquant, la même empreinte et la confirmation. */
export async function startRestore(input: RestoreStartInput, idempotencyKey: string): Promise<StartResult> {
  const known = existingForKey(idempotencyKey, 'restore');
  if (known) return known;

  const dry = loadDryRun(input.dryRunId);
  if (dry.planHash !== input.planHash) {
    throw apiError(409, 'PLAN_HASH_MISMATCH', 'Le plan ne correspond pas au rapport de simulation. Relancer la simulation.');
  }
  if (dry.blocking) throw apiError(409, 'DRY_RUN_BLOCKING', 'La simulation a signalé des problèmes bloquants ; la restauration ne peut pas démarrer.');
  if (input.confirmation !== dry.destination.db) {
    throw apiError(422, 'CONFIRMATION_MISMATCH', 'La confirmation ne correspond pas : saisir le nom exact de la base de destination.');
  }
  const age = Date.now() - Date.parse(dry.createdAt);
  if (!Number.isFinite(age) || age > DRY_RUN_MAX_AGE_MS) {
    throw apiError(409, 'DRY_RUN_EXPIRED', 'Cette simulation est trop ancienne. Lancer une nouvelle simulation.');
  }
  const req = dry.request;
  // Profil de destination modifié depuis le contrôle à blanc (adresse, compte, TLS…) : plan périmé.
  const destProfile = getProfileOr404(req.destination.connectionId);
  if (planHashOf(req, dry.backupSha256, dry.selectedCollections, destProfile) !== dry.planHash) {
    throw apiError(409, 'PLAN_STALE', 'La connexion de destination a changé depuis la simulation. Lancer une nouvelle simulation.');
  }
  const destIdentity = await withConnectionSession(req.destination.connectionId, async (session) => {
    const [identity, empty] = await Promise.all([session.identity(), session.isDatabaseEmpty(req.destination.db)]);
    if (!empty) {
      throw apiError(409, 'DESTINATION_NOT_EMPTY', `La base de destination ${q(req.destination.db)} n’est plus vide. Rien n’a été écrit.`);
    }
    return identity;
  });

  const rt = getRuntime();
  const result = rt.registry().submit({
    type: 'restore',
    idempotencyKey,
    locks: [{ key: lockKey(serverLockKey(destIdentity, req.destination.connectionId), req.destination.db), mode: 'exclusive' }],
    destRef: { connectionId: req.destination.connectionId, db: req.destination.db },
    params: {
      backupId: req.backupId,
      dryRunId: input.dryRunId,
      planHash: input.planHash,
      archiveDb: req.archiveDb,
      collections: req.collections,
      verify: req.verify,
    },
    run: (handle) => runRestore(handle, dry),
  });
  if (result.created) {
    try {
      rt.history().reports.attachToOperation(input.dryRunId, result.opId);
    } catch {
      // rapport déjà rattaché : sans effet sur l'exécution
    }
  }
  return { opId: result.opId, created: result.created, operation: result.operation };
}

// ---------------------------------------------------------------------------
// Exécution

const PHASES = ['preflight', 'checking-destination', 'restoring', 'verifying'] as const;
const POLL_MS = 2_000;

async function listUserCollections(client: MongoClient, db: string): Promise<Document[]> {
  const infos = await client.db(db).listCollections({}, { nameOnly: false }).toArray();
  return infos.filter((c) => typeof c.name === 'string' && !c.name.startsWith('system.'));
}

/** Corps de l'opération soumise au registre : contexte géré, exécution par le moteur, nettoyage. */
async function runRestore(handle: RunHandle, dry: RestoreDryRunReport): Promise<void> {
  const ctx = createManagedContext(handle, 'restore', getRuntime().history());
  try {
    const engine = await getEngine(getProfileOr404(dry.request.destination.connectionId).engine);
    await engine.backup.restore(dry.request, ctx, { planHash: dry.planHash, backupSha256: dry.backupSha256 });
  } finally {
    await ctx.dispose();
  }
}

/**
 * Exécution d'une restauration dans un contexte d'opération (fournisseur `backup.restore` du
 * moteur MongoDB). Le contrôle à blanc est rejoué ; si `expect` est fourni (contrôle à blanc
 * accepté par l'utilisateur), l'empreinte du plan et le SHA-256 de l'archive doivent être
 * identiques. Renvoie le rapport de vérification (enregistré) ; lève en cas d'échec.
 * Jamais de `--drop`, aucune suppression dans MongoDB. Le dossier temporaire du contexte est
 * libéré par son propriétaire (`runRestore`).
 */
export async function executeRestore(
  req: RestoreRequest,
  ctx: OperationContext,
  expect?: RestoreExpectation,
): Promise<VerificationReport> {
  const rt = getRuntime();
  const history = rt.history();
  const opId = ctx.opId;
  const flushProgress = () => (ctx as Partial<ManagedContext>).flushProgress?.();
  let verification: VerificationReport | null = null;
  const destDb = req.destination.db;
  let config: ToolConfigHandle | null = null;
  let wrote = false;
  let reportStored = false;
  /** Suivi du restore : son dernier état réel est persisté si l'opération s'arrête avant la fin. */
  let tracker: ProgressTracker | null = null;

  try {
    // 1. Contrôle à blanc rejoué : même plan, rien de bloquant, archive intègre.
    ctx.phase(PHASES[0], 0, PHASES.length);
    const pre = await computePreflight(req, { digest: req.verify !== 'quick', signal: ctx.signal });
    for (const c of pre.report.checks) if (c.status === 'fail') ctx.log('error', 'app', `${c.label}: ${c.detail}`);
    if (pre.report.blocking) {
      const failing = pre.report.checks.filter((c) => c.status === 'fail');
      throw apiError(409, 'PREFLIGHT_FAILED', restorePreflightFailureMessage(failing), { checks: failing });
    }
    if (expect && pre.report.planHash !== expect.planHash) {
      throw apiError(409, 'PLAN_CHANGED', 'L’archive ou le plan a changé depuis la simulation ; rien n’a été écrit.');
    }
    if (!pre.file || !pre.inspection) throw apiError(409, 'PREFLIGHT_FAILED', 'L’archive n’est pas disponible.');
    const tools = await toolsCheck(['mongorestore']);
    const mongorestore = tools.tools.mongorestore;
    if (!mongorestore) throw apiError(424, 'TOOLS_MISSING', 'mongorestore est absent ou trop ancien.');
    ctx.throwIfCancelled();

    const profile = getProfileOr404(req.destination.connectionId);
    await withConnectionSession(req.destination.connectionId, async (session) => {
      const client = session.client;

      // 2. Destination revérifiée vide JUSTE avant l'écriture.
      ctx.phase(PHASES[1], 1, PHASES.length);
      if (!(await session.isDatabaseEmpty(destDb))) {
        throw apiError(409, 'DESTINATION_NOT_EMPTY', `La base de destination ${q(destDb)} n’est pas vide ; rien n’a été écrit.`);
      }
      const { uri, password } = await toolUriFor(profile);
      config = await createToolConfigFile(ctx.tmpDir, { uri, password });
      const args = buildRestoreArgs({
        configFile: config.path,
        archiveFile: pre.file as string,
        sourceDb: req.archiveDb,
        targetDb: destDb,
        // `all` seulement si rien n'est écarté : sinon liste explicite (jamais de `system.*`).
        collections: req.collections === 'all' && pre.excluded.length === 0 ? 'all' : pre.selected.map((n) => n.collection),
        writeConcern: pre.destTopology === 'standalone' ? 'w1' : 'majority',
        ...(req.tuning.numInsertionWorkersPerCollection
          ? { numInsertionWorkersPerCollection: req.tuning.numInsertionWorkersPerCollection }
          : {}),
      });
      ctx.throwIfCancelled();

      // 3. Restauration.
      ctx.phase(PHASES[2], 2, PHASES.length);
      const dataNs = pre.selected.filter((n) => n.type !== 'view');
      // Total : octets BSON de l'archive (inspection) ; mesures : lignes `ns  133MB` de
      // mongorestore (espaces de noms de la DESTINATION) et sondage de la destination.
      const restoreTracker = new ProgressTracker({
        bytesTotal: dataNs.reduce((s, n) => s + n.bsonBytes, 0),
        collections: dataNs.map((n) => ({ ns: `${destDb}.${n.collection}`, docsTotal: n.documents, bytesTotal: n.bsonBytes })),
      });
      tracker = restoreTracker;
      const records = new Map(
        dataNs.map((n) => [
          `${destDb}.${n.collection}`,
          { sourceNs: `${n.db}.${n.collection}`, targetNs: `${destDb}.${n.collection}`, bytes: n.bsonBytes },
        ]),
      );
      ctx.recordCollections?.((c) => records.get(c.ns) ?? null);
      ctx.progress(restoreTracker.snapshot());
      ctx.setDestState('partial');
      wrote = true;
      const poller = startDestinationPoller({
        client,
        db: destDb,
        collections: dataNs.map((n) => ({ name: n.collection, docsCap: n.documents, timeseries: n.type === 'timeseries' })),
        tracker: restoreTracker,
        onSample: () => ctx.progress(restoreTracker.snapshot()),
        intervalMs: POLL_MS,
      });
      let run;
      try {
        run = await runTool({
          executable: mongorestore.path,
          args,
          signal: ctx.signal,
          secrets: password ? [password, uri] : [uri],
          sink: { log: ctx.log, progress: ctx.progress },
          tracker: restoreTracker,
        });
      } finally {
        await poller.stop();
        await (config as ToolConfigHandle | null)?.dispose();
        config = null;
        if (run?.outcome !== 'succeeded' || ctx.signal.aborted) {
          // Arrêt : dernière mesure réelle de la destination, outil arrêté.
          await finalSample(client, destDb, dataNs, restoreTracker).catch(() => {});
        }
      }
      if (run.outcome === 'cancelled' || ctx.signal.aborted) throw new OperationCancelledError(stopMessage(ctx.signal));
      if (run.outcome !== 'succeeded') {
        throw apiError(502, 'RESTORE_FAILED', `Échec de mongorestore : ${run.lastError ?? 'erreur inconnue'}`);
      }
      for (const n of dataNs) {
        restoreTracker.updateCollection(`${destDb}.${n.collection}`, { status: 'done' });
      }
      ctx.progress(restoreTracker.snapshot());
      flushProgress();

      // 4. Vérification.
      ctx.phase(PHASES[3], 3, PHASES.length);
      const report = await verifyRestore(client, ctx, {
        destDb,
        selected: pre.selected,
        verify: req.verify,
        summary: run.summary,
        archiveFile: pre.file as string,
        archiveSha256: expect?.backupSha256 ?? pre.report.backupSha256,
      });
      ctx.setDestState('complete');
      history.reports.create({ opId, kind: 'verification', result: report.result, report });
      reportStored = true;
      history.operations.upsertCollections(
        opId,
        dataNs.map((n) => ({
          sourceNs: `${n.db}.${n.collection}`,
          targetNs: `${destDb}.${n.collection}`,
          docsTotal: n.documents,
          docsDone: n.documents,
          bytes: n.bsonBytes,
          status: 'done' as const,
        })),
      );
      // Volume écrit (tableau de bord) : documents et octets BSON de l'archive restaurés,
      // indépendamment des lignes de progression de l'outil (absentes sur une copie courte).
      history.operations.update(opId, {
        docsDone: run.summary?.restored ?? dataNs.reduce((s, n) => s + n.documents, 0),
        bytesDone: dataNs.reduce((s, n) => s + n.bsonBytes, 0),
      });
      if (report.result !== 'passed') {
        throw apiError(500, 'VERIFICATION_FAILED', restoreVerificationFailureMessage(report.checks.filter((c) => c.status === 'fail')));
      }
      ctx.log('info', 'app', `Restauration dans la base ${q(destDb)} terminée et vérifiée.`);
      verification = report;
    });
  } catch (err) {
    const cancelled = err instanceof OperationCancelledError || ctx.signal.aborted;
    const stoppedTracker = tracker as ProgressTracker | null;
    if (stoppedTracker && !reportStored) {
      // Compteurs et état par collection au moment de l'arrêt, persistés quel que soit le statut.
      ctx.progress(stoppedTracker.snapshot());
      ctx.persistProgress?.();
    }
    const reason: StopReason = !cancelled ? 'failed' : isShutdownAbort(ctx.signal) ? 'shutdown' : 'cancelled';
    if (wrote && !reportStored) {
      await reportPartial(opId, ctx, req.destination.connectionId, destDb, reason, err);
    }
    if (cancelled) {
      ctx.log('warn', 'app', `${stopMessage(ctx.signal)} Rien n’a été supprimé dans MongoDB.`);
      throw new OperationCancelledError(stopMessage(ctx.signal));
    }
    ctx.log('error', 'app', `Échec de la restauration dans la base ${q(destDb)} : ${redactErrorMessage(err)}`);
    throw err;
  } finally {
    await (config as ToolConfigHandle | null)?.dispose();
  }
  if (!verification) throw apiError(500, 'RESTORE_FAILED', 'La restauration s’est terminée sans rapport de vérification.');
  return verification;
}

type StopReason = 'cancelled' | 'shutdown' | 'failed';

/** Arrêt demandé : annulation par l'utilisateur ou arrêt de l'application (jamais confondus). */
function stopMessage(signal: AbortSignal): string {
  return isShutdownAbort(signal) ? 'Restauration interrompue : arrêt de l’application.' : 'Restauration annulée.';
}

/** PREFLIGHT_FAILED : message construit depuis le détail des contrôles en échec. */
export function restorePreflightFailureMessage(failing: readonly CheckResult[]): string {
  return failedChecksMessage(failing, {
    prefix: 'Échec des contrôles préalables juste avant la restauration :',
    suffix: 'Rien n’a été écrit.',
    fallback: 'Échec des contrôles préalables juste avant la restauration ; rien n’a été écrit.',
  });
}

/** VERIFICATION_FAILED : message construit depuis le détail des contrôles en échec. */
export function restoreVerificationFailureMessage(failing: readonly CheckResult[]): string {
  return failedChecksMessage(failing, {
    prefix: 'Restauration terminée mais vérification échouée :',
    suffix: 'La base restaurée a été conservée ; voir le rapport.',
    fallback: 'Restauration terminée mais vérification échouée : voir le rapport.',
  });
}

/** Destination partielle : avertissement + rapport listant les collections créées. Jamais de suppression. */
async function reportPartial(
  opId: string,
  ctx: OperationContext,
  connectionId: string,
  destDb: string,
  reason: StopReason,
  err: unknown,
): Promise<void> {
  let created: string[] | null = null;
  try {
    created = await withConnectionSession(connectionId, async (s) =>
      (await listUserCollections(s.client, destDb)).map((c) => String(c.name)).sort(),
    );
  } catch {
    created = null;
  }
  const list = created === null ? 'inconnues (destination injoignable)' : created.length > 0 ? created.map(q).join(', ') : 'aucune';
  ctx.warn(
    'PARTIAL_DESTINATION',
    `La base de destination ${q(destDb)} est peut-être partiellement restaurée (collections : ${list}). Rien n’a été supprimé ; la contrôler ou la supprimer manuellement.`,
  );
  const report: VerificationReport = {
    opId,
    result: 'not_run',
    sourceUnchanged: 'unknown',
    checks: [
      check(
        'destination.partial',
        'État de la destination',
        'fail',
        `${
          reason === 'shutdown'
            ? 'Restauration interrompue par l’arrêt de l’application (ce n’est pas une annulation par l’utilisateur)'
            : reason === 'cancelled'
              ? 'Restauration annulée'
              : `Échec de la restauration (${redactErrorMessage(err)})`
        }. Collections présentes dans la base ${q(destDb)} : ${list}. Rien n’a été supprimé.`,
      ),
    ],
  };
  try {
    getRuntime().history().reports.create({ opId, kind: 'verification', result: 'not_run', report });
  } catch {
    // ignore
  }
}

/** Dernière mesure de la destination après l'arrêt de l'outil (aucune valeur si illisible). */
async function finalSample(client: MongoClient, destDb: string, nss: ArchiveNamespace[], tracker: ProgressTracker): Promise<void> {
  for (const n of nss) {
    if (n.type === 'timeseries') continue;
    const m = await measureDestinationCollection(client, destDb, n.collection);
    if (!m) continue;
    const ns = `${destDb}.${n.collection}`;
    if (m.count !== null && m.count > 0) tracker.updateCollection(ns, { docsDone: Math.min(m.count, n.documents) });
    if (m.size !== null && m.size > 0) tracker.setCollectionBytes(ns, m.size);
  }
}

// ---------------------------------------------------------------------------
// Vérification après restauration

/** JSON stable (clés triées), nombres en EJSON relâché (types numériques confondus). */
function normalize(value: unknown): string {
  const relaxed = JSON.parse(BSON.EJSON.stringify(value as Document, { relaxed: true })) as unknown;
  return stableStringify(relaxed);
}

/** Valeur EJSON canonique (issue de l'archive) ramenée à des types BSON puis normalisée. */
function normalizeCanonical(value: unknown): string {
  return normalize(BSON.EJSON.parse(JSON.stringify(value ?? {}), { relaxed: false }));
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    const keys = Object.keys(v as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

interface VerifyInput {
  destDb: string;
  selected: ArchiveNamespace[];
  verify: CompareLevel;
  summary: { restored: number; failed: number } | null;
  archiveFile: string;
  archiveSha256: string;
}

async function verifyRestore(client: MongoClient, ctx: OperationContext, input: VerifyInput): Promise<VerificationReport> {
  const { destDb } = input;
  const checks: CheckResult[] = [];
  const db = client.db(destDb);
  const infos = await listUserCollections(client, destDb);
  const byName = new Map(infos.map((i) => [String(i.name), i]));

  for (const ns of input.selected) {
    ctx.throwIfCancelled();
    const name = ns.collection;
    const info = byName.get(name);
    if (!info) {
      checks.push(check(`presence:${name}`, `Présence de la collection ${q(name)}`, 'fail', `La collection ${q(name)} est absente de la base de destination ${q(destDb)}.`));
      continue;
    }
    const destOptions = { ...((info.options ?? {}) as Document) };
    delete destOptions.uuid;

    // Options (validateur, plafonnement, vue…)
    const optOk = normalize(destOptions) === normalizeCanonical(ns.options);
    checks.push(
      check(
        `options:${name}`,
        `Options de ${q(name)}`,
        optOk ? 'pass' : 'fail',
        optOk
          ? `Options et validateur de la collection ${q(name)} identiques à l’archive.`
          : `Les options ou le validateur de la collection ${q(name)} diffèrent de l’archive.`,
      ),
    );

    if (ns.type === 'view') {
      checks.push(check(`count:${name}`, `Nombre de documents de ${q(name)}`, 'skipped', `Non effectué : la vue ${q(name)} ne contient pas de documents.`));
      continue;
    }

    // Comptes
    const count = await db.collection(name).countDocuments({});
    checks.push(
      check(
        `count:${name}`,
        `Nombre de documents de ${q(name)}`,
        count === ns.documents ? 'pass' : 'fail',
        count === ns.documents
          ? `${q(name)} : archive ${ns.documents}, destination ${count}.`
          : `Nombre de documents de ${q(name)} différent : archive ${ns.documents}, destination ${count}.`,
      ),
    );

    // Index
    if (ns.type === 'timeseries') {
      checks.push(check(`indexes:${name}`, `Index de ${q(name)}`, 'skipped', `Non effectué : index non comparés pour la collection de séries temporelles ${q(name)}.`));
    } else {
      const destIdx = await db.collection(name).listIndexes().toArray();
      const destMap = new Map(
        destIdx.map((i) => {
          const spec = { ...i };
          delete spec.v;
          delete spec.ns;
          return [String(i.name), normalize(spec)];
        }),
      );
      const missing: string[] = [];
      const different: string[] = [];
      for (const idx of ns.indexes) {
        const got = destMap.get(idx.name);
        if (got === undefined) missing.push(idx.name);
        else if (got !== normalizeCanonical(idx.spec)) different.push(idx.name);
        destMap.delete(idx.name);
      }
      const extra = [...destMap.keys()];
      const ok = missing.length === 0 && different.length === 0 && extra.length === 0;
      const parts = [
        missing.length ? `${missing.length < 2 ? 'absent' : 'absents'} : ${missing.join(', ')}` : '',
        different.length ? `${different.length < 2 ? 'différent' : 'différents'} : ${different.join(', ')}` : '',
        extra.length ? `${extra.length < 2 ? 'inattendu' : 'inattendus'} : ${extra.join(', ')}` : '',
      ].filter(Boolean);
      checks.push(
        check(
          `indexes:${name}`,
          `Index de ${q(name)}`,
          ok ? 'pass' : 'fail',
          ok
            ? `${plural(ns.indexes.length, 'index identique', 'index identiques')} à l’archive pour ${q(name)}.`
            : `Les index de ${q(name)} diffèrent de l’archive (${parts.join(' ; ')}).`,
        ),
      );
    }

    // Contenu (hash / deep) : empreinte des documents BSON, indépendante de l'ordre.
    if (input.verify === 'quick') continue;
    if (ns.type !== 'collection' || !ns.digest) {
      checks.push(check(`content:${name}`, `Contenu de ${q(name)}`, 'skipped', `Non effectué : empreinte du contenu indisponible pour ce type de collection (${q(name)}).`));
      continue;
    }
    const digest = new MultisetDigest();
    const cursor = db.collection(name).find({}, { raw: true, batchSize: 1000 });
    try {
      for await (const raw of cursor) {
        digest.add(raw as unknown as Uint8Array);
        if (ctx.signal.aborted) break;
      }
    } finally {
      await cursor.close().catch(() => {});
    }
    ctx.throwIfCancelled();
    const same = digest.hex() === ns.digest;
    checks.push(
      check(
        `content:${name}`,
        `Contenu de ${q(name)}`,
        same ? 'pass' : 'fail',
        same ? `Chaque document de ${q(name)} est identique octet pour octet à l’archive.` : `Les documents de ${q(name)} diffèrent de l’archive.`,
      ),
    );
  }

  // Collections inattendues dans la destination
  const expected = new Set(input.selected.map((n) => n.collection));
  const extra = [...byName.keys()].filter((n) => !expected.has(n));
  checks.push(
    extra.length === 0
      ? check('destination.extra', 'Aucune collection inattendue', 'pass', `La base de destination ${q(destDb)} ne contient que les collections restaurées.`)
      : check('destination.extra', 'Aucune collection inattendue', 'warn', `Également présentes dans la base ${q(destDb)} : ${listNames(extra, 20)}.`),
  );

  // Bilan de l'outil
  const expectedDocs = input.selected.filter((n) => n.type !== 'view').reduce((s, n) => s + n.documents, 0);
  if (input.summary === null) {
    checks.push(check('tool.summary', 'Bilan de mongorestore', 'skipped', 'Non effectué : mongorestore n’a pas affiché de bilan.'));
  } else {
    const ok = input.summary.failed === 0 && input.summary.restored === expectedDocs;
    checks.push(
      check(
        'tool.summary',
        'Bilan de mongorestore',
        ok ? 'pass' : 'fail',
        `mongorestore a signalé ${plural(input.summary.restored, 'document restauré', 'documents restaurés')} et ${input.summary.failed} en échec (archive : ${expectedDocs}).`,
      ),
    );
  }

  // Archive (la « source ») inchangée pendant la restauration
  let sourceUnchanged: VerificationReport['sourceUnchanged'] = 'unknown';
  try {
    const after = await sha256File(input.archiveFile, ctx.signal);
    sourceUnchanged = after === input.archiveSha256 ? 'yes' : 'changed';
    checks.push(
      check(
        'archive.unchanged',
        'Archive inchangée pendant la restauration',
        sourceUnchanged === 'yes' ? 'pass' : 'fail',
        sourceUnchanged === 'yes' ? 'Somme de contrôle SHA-256 identique avant et après.' : 'Le fichier d’archive a changé pendant la restauration.',
      ),
    );
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    checks.push(check('archive.unchanged', 'Archive inchangée pendant la restauration', 'skipped', 'Non effectué : l’archive n’a pas pu être relue.'));
  }

  if (input.verify !== 'quick') {
    ctx.log('info', 'app', `Vérification du contenu (${input.verify === 'hash' ? 'empreinte' : 'document par document'}) : empreintes des documents de la base ${q(destDb)} comparées à l’archive.`);
  }
  return {
    opId: ctx.opId,
    result: checks.some((c) => c.status === 'fail') ? 'failed' : 'passed',
    checks,
    sourceUnchanged,
  };
}

// ---------------------------------------------------------------------------
// Consultation

export interface RestoreDetail {
  operation: ReturnType<typeof operationView>;
  dryRun: RestoreDryRunReport | null;
  verification: VerificationReport | null;
  verificationReportId: string | null;
}

function operationView(opId: string) {
  const rt = getRuntime();
  const live = rt.registry().get(opId);
  if (live) return live;
  const stored = rt.history().operations.get(opId);
  if (!stored) return null;
  const { params: _p, docsDone: _d, bytesDone: _b, ...op } = stored;
  return op;
}

/** GET /api/restores/[opId] : opération, contrôle à blanc et rapport de vérification. */
export function getRestoreDetail(opId: string): RestoreDetail {
  const op = operationView(opId);
  if (!op || op.type !== 'restore') throw notFound('Opération de restauration introuvable.');
  const reports = getRuntime().history().reports.listByOperation(opId);
  let dryRun: RestoreDryRunReport | null = null;
  let verification: VerificationReport | null = null;
  let verificationReportId: string | null = null;
  for (const r of reports) {
    try {
      if (r.kind === 'dryrun') dryRun = JSON.parse(r.json) as RestoreDryRunReport;
      if (r.kind === 'verification') {
        verification = JSON.parse(r.json) as VerificationReport;
        verificationReportId = r.id;
      }
    } catch {
      // rapport illisible : ignoré
    }
  }
  return { operation: op, dryRun, verification, verificationReportId };
}
