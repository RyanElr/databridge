import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MongoClient } from 'mongodb';
import { resolveBackupDir } from '../config/settings';
import { getConnector, getProfileOr404 } from '../engines/registry';
import { mapMongoError } from '../engines/mongodb/errorMapper';
import { transportCheck } from '../engines/mongodb/transport';
import { checkSamePhysicalDatabase } from '../engines/mongodb/identity';
import { evaluatePrivileges, type Privilege } from '../engines/mongodb/privileges';
import type { MongoSession } from '../engines/mongodb/session';
import type { ToolsStatus } from '../process/toolLocator';
import { getToolsStatus } from '../process/toolsCache';
import { getRuntime } from '../runtime';
import { getSecretManager } from '../secrets';
import type {
  CheckResult,
  CollectionSummary,
  ConnectionProfile,
  ConnectionSecret,
  DryRunCollection,
  MigrationPlan,
  PrivilegeAction,
  ServerIdentity,
  ServerInfo,
} from '../types';
import { UNKNOWN_FREE_DISK } from '../types/reports';
import { checkCollectionName, checkDbName } from '../validation/names';
import { toolSafeCollectionName } from '../validation/toolNames';
import { formatBytes, listNames, plural, q } from '../text/fr';
import { computePlanHash, normalizePlan, selectedCollections, type MigrationDryRun } from './planner';

/**
 * Contrôle à blanc d'une migration (cf. ARCHITECTURE F, étape 1). AUCUNE écriture :
 * seules des commandes de lecture sont émises (hello, buildInfo, connectionStatus,
 * listDatabases, listCollections, listIndexes, $collStats) et `fs.statfs` localement.
 *
 * Chaque contrôle renvoie `pass` / `warn` / `fail` / `skipped` avec un détail en FRANÇAIS
 * (langue de l'interface). Un seul `fail` rend le rapport bloquant.
 */

export const DISK_MARGIN = 1.2;
export { UNKNOWN_FREE_DISK };

/** Identifiants des contrôles, dans l'ordre d'affichage. */
export const PREFLIGHT_CHECK_IDS = [
  'plan.distinct',
  'plan.names',
  'tools.available',
  'source.connection',
  'destination.connection',
  'source.transport',
  'destination.transport',
  'plan.samePhysical',
  'version.compatibility',
  'version.timeseries',
  'source.database',
  'source.collections',
  'source.privileges',
  'source.readOnlyAccount',
  'destination.privileges',
  'destination.empty',
  'destination.namespaces',
  'source.indexes',
  'source.views',
  'size.estimate',
  'disk.space',
] as const;
export type PreflightCheckId = (typeof PREFLIGHT_CHECK_IDS)[number];

/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */

export interface MigrationSide {
  role: 'source' | 'destination';
  profile: ConnectionProfile;
  secret: ConnectionSecret | null;
  session: MongoSession | null;
  info: ServerInfo | null;
  identity: ServerIdentity | null;
  /** Erreur de connexion lisible (français), `null` si connecté. */
  error: string | null;
  errorCode: string | null;
}

export interface MigrationSides {
  source: MigrationSide;
  destination: MigrationSide;
  close(): Promise<void>;
}

export interface PreflightDeps {
  loadProfile(id: string): ConnectionProfile;
  loadSecret(profile: ConnectionProfile): Promise<ConnectionSecret | null>;
  openSession(profile: ConnectionProfile, secret: ConnectionSecret | null): Promise<MongoSession>;
  locateTools(): Promise<ToolsStatus>;
  backupDir(): string;
  freeDiskBytes(dir: string): Promise<number | null>;
  now(): Date;
}

/** Espace libre (octets) du système de fichiers qui contiendra `dir` (ancêtre existant). */
export async function defaultFreeDiskBytes(dir: string): Promise<number | null> {
  let current = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    try {
      const s = await fs.promises.statfs(current);
      return Number(s.bavail) * Number(s.bsize);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const parent = path.dirname(current);
      if (code !== 'ENOENT' || parent === current) return null;
      current = parent;
    }
  }
  return null;
}

export function defaultPreflightDeps(): PreflightDeps {
  return {
    loadProfile: (id) => getProfileOr404(id),
    loadSecret: async (profile) => (await getSecretManager()).load(profile),
    openSession: (profile, secret) => getConnector('mongodb').open(profile, secret),
    locateTools: () => getToolsStatus({ toolsDir: getRuntime().settings().toolsDir }),
    backupDir: () => resolveBackupDir(getRuntime().settings()),
    freeDiskBytes: defaultFreeDiskBytes,
    now: () => new Date(),
  };
}

const CONNECTION_MESSAGES: Record<string, string> = {
  SECRET_REQUIRED: 'Un mot de passe est nécessaire pour cette connexion : l’enregistrer dans le profil de connexion.',
  AUTH_FAILED: 'Échec de l’authentification : vérifier le nom d’utilisateur, le mot de passe et la base d’authentification.',
  NOT_AUTHORIZED: 'Le compte n’est pas autorisé à exécuter les commandes nécessaires.',
  DNS_ERROR: 'Le nom d’hôte n’a pas pu être résolu (DNS).',
  CONNECTION_REFUSED: 'Le serveur a refusé la connexion.',
  TLS_ERROR: 'Erreur TLS lors de la connexion au serveur.',
  TLS_CA_FILE: 'Le fichier CA TLS n’a pas pu être lu.',
  ATLAS_IP_ACCESS_LIST: 'Le serveur est injoignable : vérifier la liste d’accès IP d’Atlas.',
  TIMEOUT: 'Le serveur n’a pas répondu à temps.',
  NETWORK_ERROR: 'Erreur réseau lors des échanges avec le serveur.',
  NO_PRIMARY: 'Aucun nœud primaire disponible dans le replica set.',
  INVALID_CONFIGURATION: 'Les paramètres de connexion sont invalides.',
  CONNECTION_FAILED: 'La connexion au serveur a échoué.',
};

/** Message de connexion en français (jamais le texte brut du pilote, qui peut contenir l'URI). */
export function connectionErrorMessage(err: unknown): { code: string; message: string } {
  const apiCode = (err as { code?: unknown }).code;
  if (apiCode === 'SECRET_REQUIRED') return { code: 'SECRET_REQUIRED', message: CONNECTION_MESSAGES.SECRET_REQUIRED as string };
  if (apiCode === 'INVALID_URI') return { code: 'INVALID_URI', message: CONNECTION_MESSAGES.INVALID_CONFIGURATION as string };
  const mapped = mapMongoError(err);
  return { code: mapped.code, message: CONNECTION_MESSAGES[mapped.code] ?? (CONNECTION_MESSAGES.CONNECTION_FAILED as string) };
}

async function openSide(
  role: 'source' | 'destination',
  profile: ConnectionProfile,
  deps: PreflightDeps,
): Promise<MigrationSide> {
  const side: MigrationSide = { role, profile, secret: null, session: null, info: null, identity: null, error: null, errorCode: null };
  try {
    side.secret = await deps.loadSecret(profile);
    side.session = await deps.openSession(profile, side.secret);
    const [info, identity] = await Promise.all([side.session.serverInfo(), side.session.identity()]);
    side.info = info;
    side.identity = identity;
  } catch (err) {
    const { code, message } = connectionErrorMessage(err);
    side.error = message;
    side.errorCode = code;
    await side.session?.close().catch(() => {});
    side.session = null;
  }
  return side;
}

/**
 * Charge les deux profils (404 si absent) et ouvre une session sur chacun.
 * Un serveur injoignable n'est pas une exception : l'erreur est portée par `side.error`.
 * L'appelant DOIT appeler `close()`.
 */
export async function openMigrationSides(plan: MigrationPlan, deps: PreflightDeps): Promise<MigrationSides> {
  const srcProfile = deps.loadProfile(plan.source.connectionId);
  const dstProfile = deps.loadProfile(plan.destination.connectionId);
  const [source, destination] = await Promise.all([
    openSide('source', srcProfile, deps),
    openSide('destination', dstProfile, deps),
  ]);
  return {
    source,
    destination,
    async close() {
      await Promise.all([source.session?.close(), destination.session?.close()]);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Droits                                                              */
/* ------------------------------------------------------------------ */

export type AccountPrivileges =
  | { kind: 'list'; privileges: Privilege[] }
  /** Authentification désactivée : aucun contrôle d'accès. */
  | { kind: 'noAuth' }
  | { kind: 'denied' }
  | { kind: 'unreadable' };

/** `connectionStatus {showPrivileges:true}` (lecture seule). */
export async function readAccountPrivileges(client: MongoClient, db: string): Promise<AccountPrivileges> {
  let reply: { authInfo?: { authenticatedUsers?: unknown[]; authenticatedUserPrivileges?: Privilege[] } };
  try {
    reply = (await client.db('admin').command({ connectionStatus: 1, showPrivileges: true })) as typeof reply;
  } catch {
    return { kind: 'unreadable' };
  }
  const users = reply.authInfo?.authenticatedUsers ?? [];
  if (users.length === 0) {
    try {
      const cursor = client.db(db).listCollections({}, { nameOnly: true, batchSize: 1 });
      await cursor.next();
      await cursor.close();
      return { kind: 'noAuth' };
    } catch {
      return { kind: 'denied' };
    }
  }
  const privileges = reply.authInfo?.authenticatedUserPrivileges;
  return Array.isArray(privileges) ? { kind: 'list', privileges } : { kind: 'unreadable' };
}

/** Actions qui permettent de modifier une base (pour l'avertissement « compte source en écriture »). */
export const WRITE_ACTIONS = [
  'insert',
  'update',
  'remove',
  'createCollection',
  'dropCollection',
  'createIndex',
  'dropIndex',
  'collMod',
  'convertToCapped',
  'renameCollectionSameDB',
  'dropDatabase',
] as const;

/** Actions d'écriture accordées sur `db` (toute la base ou certaines collections). */
export function grantedWriteActions(privileges: readonly Privilege[], db: string): string[] {
  const out = new Set<string>();
  for (const p of privileges) {
    const r = p.resource;
    const applies = r.anyResource === true || (r.cluster !== true && (r.db === db || r.db === ''));
    if (!applies) continue;
    for (const a of WRITE_ACTIONS) {
      if (p.actions.includes(a) || p.actions.includes('anyAction')) out.add(a);
    }
  }
  return WRITE_ACTIONS.filter((a) => out.has(a));
}

export function sourcePrivilegeCheck(acc: AccountPrivileges, db: string): CheckResult {
  const base = { id: 'source.privileges', label: 'Accès en lecture à la source' };
  switch (acc.kind) {
    case 'noAuth':
      return { ...base, status: 'pass', detail: 'Authentification désactivée sur le serveur source : aucun contrôle d’accès.' };
    case 'denied':
      return { ...base, status: 'fail', detail: `Le compte source ne peut pas lire la base ${q(db)}.` };
    case 'unreadable':
      return {
        ...base,
        status: 'warn',
        detail: `Les droits n’ont pas pu être lus sur le serveur source (fréquent sur Atlas). L’accès en lecture à ${q(db)} (find, listCollections, listIndexes) sera contrôlé à l’exécution de la migration.`,
      };
    case 'list': {
      const r = evaluatePrivileges(acc.privileges, db, 'read');
      if (r.status === 'pass') return { ...base, status: 'pass', detail: `Accès en lecture à la base ${q(db)} confirmé (find, listCollections, listIndexes).` };
      if (r.status === 'warn') {
        return { ...base, status: 'warn', detail: `Accès en lecture limité à certaines collections de la base ${q(db)} pour : ${r.missing.join(', ')}.` };
      }
      return {
        ...base,
        status: 'fail',
        detail: `Droits manquants sur la base ${q(db)} : ${r.missing.join(', ')}. Accorder le rôle read sur ${q(db)}.`,
      };
    }
  }
}

export function sourceReadOnlyCheck(acc: AccountPrivileges, db: string): CheckResult {
  const base = { id: 'source.readOnlyAccount', label: 'Compte source en lecture seule' };
  switch (acc.kind) {
    case 'noAuth':
      return {
        ...base,
        status: 'warn',
        detail: 'Authentification désactivée sur le serveur source : n’importe quel client peut y écrire. Recommandé : activer l’authentification et utiliser un compte en lecture seule (rôle read) pour la source.',
      };
    case 'denied':
    case 'unreadable':
      return { ...base, status: 'skipped', detail: `Les droits du compte source sur ${q(db)} n’ont pas pu être lus.` };
    case 'list': {
      const granted = grantedWriteActions(acc.privileges, db);
      if (granted.length === 0) return { ...base, status: 'pass', detail: `Le compte source n’a aucun droit d’écriture sur la base ${q(db)}.` };
      return {
        ...base,
        status: 'warn',
        detail: `Le compte source peut modifier la base ${q(db)} (${granted.slice(0, 6).join(', ')}${granted.length > 6 ? ', …' : ''}). DataBridge n’écrit jamais dans la source, mais un compte en lecture seule (rôle read) est recommandé.`,
      };
    }
  }
}

export function destinationPrivilegeCheck(acc: AccountPrivileges, db: string): CheckResult {
  const base = { id: 'destination.privileges', label: 'Accès en écriture à la destination' };
  const advice = `Le rôle readWrite seul ne suffit pas : la restauration exige bypassDocumentValidation. Accorder readWrite et dbAdmin sur ${q(db)} (ou le rôle restore).`;
  switch (acc.kind) {
    case 'noAuth':
      return { ...base, status: 'pass', detail: 'Authentification désactivée sur le serveur de destination : aucun contrôle d’accès.' };
    case 'denied':
      return { ...base, status: 'fail', detail: `Le compte de destination ne peut pas accéder à la base ${q(db)}. ${advice}` };
    case 'unreadable':
      return {
        ...base,
        status: 'warn',
        detail: `Les droits n’ont pas pu être lus sur le serveur de destination (fréquent sur Atlas) ; ils seront contrôlés à l’exécution de la migration. Nécessaires : insert, createCollection, createIndex, bypassDocumentValidation et l’accès en lecture. ${advice}`,
      };
    case 'list': {
      const write = evaluatePrivileges(acc.privileges, db, 'write');
      const read = evaluatePrivileges(acc.privileges, db, 'read');
      const missing: PrivilegeAction[] = [...write.missing, ...read.missing];
      if (missing.length === 0) {
        return {
          ...base,
          status: 'pass',
          detail: `Accès en écriture à la base ${q(db)} confirmé (insert, createCollection, createIndex, bypassDocumentValidation, lecture).`,
        };
      }
      const onlyBypass = write.missing.length === 1 && write.missing[0] === 'bypassDocumentValidation' && read.missing.length === 0;
      if (onlyBypass) {
        return {
          ...base,
          status: 'fail',
          detail: `Le compte de destination peut écrire dans la base ${q(db)} mais n’a pas bypassDocumentValidation. ${advice}`,
        };
      }
      const readNote = read.missing.length > 0 ? ' L’accès en lecture est aussi nécessaire pour vérifier la copie.' : '';
      return { ...base, status: 'fail', detail: `Droits manquants sur la base ${q(db)} : ${missing.join(', ')}.${readNote} ${advice}` };
    }
  }
}

/* ------------------------------------------------------------------ */
/* Contrôles purs                                                      */
/* ------------------------------------------------------------------ */

export function versionChecks(source: ServerInfo, destination: ServerInfo, hasTimeseries: boolean): CheckResult[] {
  const s = source.version;
  const d = destination.version;
  const checks: CheckResult[] = [];
  const base = { id: 'version.compatibility', label: 'Compatibilité des versions des serveurs' };
  if (d.major < s.major) {
    checks.push({
      ...base,
      status: 'fail',
      detail: `La destination (${d.raw}) a une version majeure inférieure à celle de la source (${s.raw}) : non pris en charge.`,
    });
  } else if (d.major - s.major > 1) {
    checks.push({ ...base, status: 'warn', detail: `Plus d’une version majeure d’écart (${s.raw} → ${d.raw}).` });
  } else {
    checks.push({ ...base, status: 'pass', detail: `${s.raw} → ${d.raw}.` });
  }
  if (hasTimeseries) {
    const ok = d.major >= 5;
    checks.push({
      id: 'version.timeseries',
      label: 'Collections de séries temporelles',
      status: ok ? 'pass' : 'fail',
      detail: ok
        ? 'La destination prend en charge les collections de séries temporelles.'
        : `Les collections de séries temporelles exigent MongoDB 5.0 ou ultérieur (destination : ${d.raw}).`,
    });
  }
  return checks;
}

export { formatBytes };

function indexSummaryDetail(collections: readonly CollectionSummary[]): string {
  let total = 0;
  const counters = { unique: 0, ttl: 0, partial: 0, sparse: 0, hidden: 0, text: 0, geo: 0, wildcard: 0 };
  const kindLabels: Record<keyof typeof counters, [string, string]> = {
    unique: ['unique', 'uniques'],
    ttl: ['TTL', 'TTL'],
    partial: ['partiel', 'partiels'],
    sparse: ['sparse', 'sparse'],
    hidden: ['masqué', 'masqués'],
    text: ['texte', 'texte'],
    geo: ['géospatial', 'géospatiaux'],
    wildcard: ['wildcard', 'wildcard'],
  };
  for (const c of collections) {
    for (const ix of c.indexes) {
      total++;
      if (ix.unique) counters.unique++;
      if (ix.expireAfterSeconds !== undefined) counters.ttl++;
      if (ix.partialFilterExpression) counters.partial++;
      if (ix.sparse) counters.sparse++;
      if (ix.hidden) counters.hidden++;
      const values = Object.values(ix.key);
      if (values.includes('text')) counters.text++;
      if (values.includes('2dsphere') || values.includes('2d')) counters.geo++;
      if (Object.keys(ix.key).some((k) => k.includes('$**'))) counters.wildcard++;
    }
  }
  const parts = Object.entries(counters)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => {
      const [one, many] = kindLabels[k as keyof typeof counters];
      return plural(n, one, many);
    });
  return `${plural(total, 'index sera reconstruit', 'index seront reconstruits')} dans la destination${parts.length ? ` (${parts.join(', ')})` : ''}. Les index Atlas Search et Vector Search ne sont pas migrés.`;
}

/* ------------------------------------------------------------------ */
/* Contrôle à blanc                                                    */
/* ------------------------------------------------------------------ */

export interface PreflightResult {
  report: MigrationDryRun;
  tools: ToolsStatus;
  /** Toutes les collections visibles de la base source (`null` si illisible). */
  sourceCollections: CollectionSummary[] | null;
  /** Collections retenues (présentes). */
  selected: CollectionSummary[];
}

/** Exécute tous les contrôles sur des sessions déjà ouvertes. Lecture seule. */
export async function runPreflightChecks(
  inputPlan: MigrationPlan,
  sides: MigrationSides,
  deps: PreflightDeps,
): Promise<PreflightResult> {
  const plan = normalizePlan(inputPlan);
  const { source, destination } = sides;
  const srcDb = plan.source.db;
  const dstDb = plan.destination.db;
  const checks: CheckResult[] = [];
  const add = (c: CheckResult) => checks.push(c);
  const skip = (id: string, label: string, detail: string) => add({ id, label, status: 'skipped', detail });

  // Plan
  const sameRef = plan.source.connectionId === plan.destination.connectionId && srcDb === dstDb;
  add({
    id: 'plan.distinct',
    label: 'Source et destination distinctes',
    status: sameRef ? 'fail' : 'pass',
    detail: sameRef
      ? `La destination est la même connexion et la même base (${q(srcDb)}) que la source.`
      : `Source ${q(srcDb)} → destination ${q(dstDb)}.`,
  });
  const srcName = checkDbName(srcDb, 'source');
  const dstName = checkDbName(dstDb, 'destination');
  add({
    id: 'plan.names',
    label: 'Noms des bases',
    status: srcName.ok && dstName.ok ? 'pass' : 'fail',
    detail:
      srcName.ok && dstName.ok
        ? `Les noms ${q(srcDb)} et ${q(dstDb)} respectent les règles de nommage de MongoDB.`
        : `Nom de base invalide (${[srcName.ok ? null : `source ${q(srcDb)}`, dstName.ok ? null : `destination ${q(dstDb)}`].filter(Boolean).join(', ')}) : moins de 64 octets ; ni espace, ni / \\ . " $ (ni * < > : | ? pour la destination) ; admin, local et config sont interdites.`,
  });

  // Outils (en parallèle des lectures serveur)
  const toolsPromise = deps.locateTools();

  // Connexions
  for (const side of [source, destination]) {
    const id = `${side.role}.connection`;
    const label = side.role === 'source' ? 'Serveur source joignable' : 'Serveur de destination joignable';
    if (side.error || !side.info) add({ id, label, status: 'fail', detail: side.error ?? (side.role === 'source' ? 'Le serveur source est injoignable.' : 'Le serveur de destination est injoignable.') });
    else {
      add({
        id,
        label,
        status: 'pass',
        detail: `MongoDB ${side.info.version.raw}, ${side.info.topology}${side.info.atlas ? ' (Atlas)' : ''}.`,
      });
    }
  }

  // Transport : avertissement quand TLS est désactivé vers un hôte hors bouclage.
  for (const side of [source, destination]) {
    const t = transportCheck(side.role, side.profile);
    if (t) add(t);
  }

  const tools = await toolsPromise;
  if (tools.ok && tools.mongodump && tools.mongorestore) {
    add({
      id: 'tools.available',
      label: 'Outils MongoDB',
      status: 'pass',
      detail: `mongodump ${tools.mongodump.version} et mongorestore ${tools.mongorestore.version} trouvés.`,
    });
  } else {
    const problems = tools.problems.map((p) =>
      p.code === 'VERSION_TOO_OLD'
        ? `${p.name} est trop ancien (100.9 ou ultérieur requis)`
        : p.code === 'VERSION_UNREADABLE'
          ? `${p.name} ne répond pas à --version`
          : `${p.name} est introuvable`,
    );
    add({
      id: 'tools.available',
      label: 'Outils MongoDB',
      status: 'fail',
      detail: `${problems.join(' ; ')}. Installer les outils MongoDB (MongoDB Database Tools 100.9 ou ultérieur) ou indiquer leur dossier dans Réglages > Dossier des outils MongoDB.`,
    });
  }

  const srcOk = source.session !== null && source.info !== null;
  const dstOk = destination.session !== null && destination.info !== null;
  const unreachable = (role: 'source' | 'destination') =>
    role === 'source' ? 'Non effectué : le serveur source est injoignable.' : 'Non effectué : le serveur de destination est injoignable.';

  // Même base physique
  if (source.identity && destination.identity) {
    const r = checkSamePhysicalDatabase({ identity: source.identity, db: srcDb }, { identity: destination.identity, db: dstDb });
    let detail: string;
    if (r.blocked) {
      detail =
        r.servers === 'same'
          ? `La source et la destination sont la même base ${q(dstDb)} sur le même serveur.`
          : `Même nom de base ${q(dstDb)} et serveurs impossibles à distinguer avec certitude : refusé par sécurité.`;
    } else if (r.servers === 'same') {
      detail = 'Même serveur, noms de base différents : autorisé.';
    } else if (srcDb === dstDb) {
      detail = `Même nom de base ${q(dstDb)} sur deux serveurs distincts : autorisé.`;
    } else {
      detail = r.servers === 'different' ? 'Serveurs différents.' : 'Noms de base différents : autorisé.';
    }
    add({ id: 'plan.samePhysical', label: 'Bases physiques distinctes', status: r.blocked ? 'fail' : 'pass', detail });
  } else if (srcDb === dstDb) {
    add({
      id: 'plan.samePhysical',
      label: 'Bases physiques distinctes',
      status: 'fail',
      detail: `Même nom de base ${q(dstDb)} et serveurs non identifiés : refusé par sécurité.`,
    });
  } else {
    skip('plan.samePhysical', 'Bases physiques distinctes', 'Non effectué : un serveur n’a pas pu être identifié (noms de base différents).');
  }

  // Collections de la source
  let sourceCollections: CollectionSummary[] | null = null;
  if (srcOk) {
    try {
      sourceCollections = await (source.session as MongoSession).listCollections(srcDb);
    } catch {
      sourceCollections = null;
    }
  }
  const wanted = selectedCollections(plan);
  let selected: CollectionSummary[] = [];
  if (!srcOk) {
    skip('source.database', 'Base source', unreachable('source'));
    skip('source.collections', 'Collections sélectionnées', unreachable('source'));
  } else if (sourceCollections === null) {
    add({ id: 'source.database', label: 'Base source', status: 'fail', detail: `Les collections de la base ${q(srcDb)} n’ont pas pu être listées.` });
    skip('source.collections', 'Collections sélectionnées', `Non effectué : les collections de la base source ${q(srcDb)} n’ont pas pu être listées.`);
  } else if (sourceCollections.length === 0) {
    add({
      id: 'source.database',
      label: 'Base source',
      status: 'fail',
      detail: `La base source ${q(srcDb)} n’existe pas ou ne contient aucune collection.`,
    });
    skip('source.collections', 'Collections sélectionnées', `Non effectué : la base source ${q(srcDb)} est vide.`);
  } else {
    add({
      id: 'source.database',
      label: 'Base source',
      status: 'pass',
      detail: `La base ${q(srcDb)} contient ${plural(sourceCollections.length, 'collection ou vue', 'collections ou vues')}.`,
    });
    const byName = new Map(sourceCollections.map((c) => [c.name, c]));
    const missing = wanted ? wanted.filter((n) => !byName.has(n)) : [];
    selected = wanted ? wanted.flatMap((n) => byName.get(n) ?? []) : [...sourceCollections];
    const unsafe = selected.filter((c) => !toolSafeCollectionName(c.name, srcDb)).map((c) => c.name);
    const unsafeOthers =
      wanted && wanted.length > 1
        ? sourceCollections.filter((c) => !wanted.includes(c.name) && !toolSafeCollectionName(c.name, srcDb)).map((c) => c.name)
        : [];
    if (missing.length > 0) {
      add({
        id: 'source.collections',
        label: 'Collections sélectionnées',
        status: 'fail',
        detail: `${missing.length < 2 ? 'Collection sélectionnée introuvable' : 'Collections sélectionnées introuvables'} dans la base ${q(srcDb)} : ${listNames(missing)}.`,
      });
    } else if (unsafe.length > 0 || unsafeOthers.length > 0) {
      add({
        id: 'source.collections',
        label: 'Collections sélectionnées',
        status: 'fail',
        detail: `Noms de collection de la base ${q(srcDb)} non pris en charge par les outils MongoDB (par exemple contenant « $ ») : ${listNames([...unsafe, ...unsafeOthers])}.`,
      });
    } else {
      const kinds = { collection: 0, view: 0, timeseries: 0 };
      for (const c of selected) kinds[c.type]++;
      add({
        id: 'source.collections',
        label: 'Collections sélectionnées',
        status: 'pass',
        detail: `${wanted ? `${selected.length} sur ${sourceCollections.length} ${selected.length < 2 ? 'sélectionnée' : 'sélectionnées'}` : `${selected.length < 2 ? 'Sélection complète' : `Les ${selected.length} sélectionnées`}`} dans la base ${q(srcDb)} : ${plural(kinds.collection, 'collection', 'collections')}, ${plural(kinds.view, 'vue', 'vues')}, ${plural(kinds.timeseries, 'série temporelle', 'séries temporelles')}.`,
      });
    }
  }

  // Versions
  const hasTimeseries = selected.some((c) => c.type === 'timeseries');
  if (srcOk && dstOk) {
    for (const c of versionChecks(source.info as ServerInfo, destination.info as ServerInfo, hasTimeseries)) add(c);
  } else {
    skip('version.compatibility', 'Compatibilité des versions des serveurs', 'Non effectué : un serveur est injoignable.');
  }

  // Droits
  if (srcOk) {
    const acc = await readAccountPrivileges((source.session as MongoSession).client, srcDb);
    add(sourcePrivilegeCheck(acc, srcDb));
    add(sourceReadOnlyCheck(acc, srcDb));
  } else {
    skip('source.privileges', 'Accès en lecture à la source', unreachable('source'));
    skip('source.readOnlyAccount', 'Compte source en lecture seule', unreachable('source'));
  }
  if (dstOk) {
    const acc = await readAccountPrivileges((destination.session as MongoSession).client, dstDb);
    add(destinationPrivilegeCheck(acc, dstDb));
  } else {
    skip('destination.privileges', 'Accès en écriture à la destination', unreachable('destination'));
  }

  // Destination vide
  if (dstOk) {
    add(await destinationEmptyCheck((destination.session as MongoSession).client, dstDb));
  } else {
    skip('destination.empty', 'Base de destination vide', unreachable('destination'));
  }

  // Espaces de noms cibles
  if (selected.length > 0) {
    const tooLong = selected.filter((c) => !checkCollectionName(c.name, dstDb).ok).map((c) => c.name);
    add({
      id: 'destination.namespaces',
      label: 'Espaces de noms de destination',
      status: tooLong.length > 0 ? 'fail' : 'pass',
      detail:
        tooLong.length > 0
          ? `Espace de noms trop long dans la base ${q(dstDb)} (255 octets au maximum) : ${listNames(tooLong)}.`
          : `${plural(selected.length, 'espace de noms sera créé', 'espaces de noms seront créés')} dans la base ${q(dstDb)}.`,
    });
    add({ id: 'source.indexes', label: 'Index', status: 'pass', detail: indexSummaryDetail(selected) });
  } else {
    skip('destination.namespaces', 'Espaces de noms de destination', 'Non effectué : aucune collection à migrer.');
    skip('source.indexes', 'Index', 'Non effectué : aucune collection à migrer.');
  }

  // Vues dont la collection d'origine n'est pas sélectionnée
  const views = selected.filter((c) => c.type === 'view');
  if (views.length > 0) {
    const names = new Set(selected.map((c) => c.name));
    const orphan = views.filter((v) => typeof v.options.viewOn === 'string' && !names.has(v.options.viewOn as string));
    add({
      id: 'source.views',
      label: 'Vues',
      status: orphan.length > 0 ? 'warn' : 'pass',
      detail:
        orphan.length > 0
          ? `${orphan.length < 2 ? 'Vue dépendant' : 'Vues dépendant'} d’une collection non sélectionnée de la base ${q(srcDb)} : ${listNames(orphan.map((v) => v.name))}. ${orphan.length < 2 ? 'Elle sera créée mais ne renverra' : 'Elles seront créées mais ne renverront'} aucune donnée.`
          : `${plural(views.length, 'définition de vue sera copiée', 'définitions de vue seront copiées')}.`,
    });
  }

  // Taille et disque
  const dataCollections = selected.filter((c) => c.type !== 'view');
  const unknownSize = dataCollections.filter((c) => c.dataSize === null).map((c) => c.name);
  const estimatedBytes = dataCollections.reduce((s, c) => s + (c.dataSize ?? 0), 0);
  const estimatedDocs = dataCollections.reduce((s, c) => s + (c.count ?? 0), 0);
  if (selected.length === 0) {
    skip('size.estimate', 'Taille estimée', 'Non effectué : aucune collection à migrer.');
  } else {
    add({
      id: 'size.estimate',
      label: 'Taille estimée',
      status: unknownSize.length > 0 ? 'warn' : 'pass',
      detail:
        `Environ ${formatBytes(estimatedBytes)} de données (BSON non compressé) dans environ ${plural(estimatedDocs, 'document', 'documents')}.` +
        (unknownSize.length > 0 ? ` Taille inconnue pour : ${listNames(unknownSize)}.` : ''),
    });
  }
  const backupDir = deps.backupDir();
  const free = await deps.freeDiskBytes(backupDir);
  const needed = Math.ceil(estimatedBytes * DISK_MARGIN);
  if (free === null) {
    skip('disk.space', 'Espace disque libre', 'L’espace libre du dossier des sauvegardes n’a pas pu être mesuré.');
  } else {
    add({
      id: 'disk.space',
      label: 'Espace disque libre',
      status: free >= needed ? 'pass' : 'fail',
      detail:
        free >= needed
          ? `${formatBytes(free)} libres dans le dossier des sauvegardes ; environ ${formatBytes(needed)} nécessaires (1,2 × la taille des données).`
          : `Espace libre insuffisant dans le dossier des sauvegardes : ${formatBytes(free)} libres, environ ${formatBytes(needed)} nécessaires (1,2 × la taille des données).`,
    });
  }

  const ordered = orderChecks(checks);
  const collections: DryRunCollection[] = selected.map((c) => ({
    source: `${srcDb}.${c.name}`,
    target: `${dstDb}.${c.name}`,
    count: c.count ?? 0,
    dataSize: c.dataSize ?? 0,
    indexes: c.indexes.length,
    type: c.type,
  }));
  const report: MigrationDryRun = {
    id: randomUUID(),
    planHash: computePlanHash(plan, source.profile, destination.profile),
    checks: ordered,
    blocking: ordered.some((c) => c.status === 'fail'),
    collections,
    estimatedBytes,
    freeDiskBytes: free ?? UNKNOWN_FREE_DISK,
    sourceVersion: source.info?.version.raw ?? '',
    destVersion: destination.info?.version.raw ?? '',
    toolsVersion: tools.mongodump?.version ?? '',
    createdAt: deps.now().toISOString(),
    plan,
  };
  return { report, tools, sourceCollections, selected };
}

function orderChecks(checks: CheckResult[]): CheckResult[] {
  const rank = (id: string) => {
    const i = (PREFLIGHT_CHECK_IDS as readonly string[]).indexOf(id);
    return i === -1 ? PREFLIGHT_CHECK_IDS.length : i;
  };
  return [...checks].sort((a, b) => rank(a.id) - rank(b.id));
}

/** Destination vide (vues comprises) et sans base homonyme à la casse près. */
export async function destinationEmptyCheck(client: MongoClient, db: string): Promise<CheckResult> {
  const base = { id: 'destination.empty', label: 'Base de destination vide' };
  let names: string[];
  try {
    names = (await client.db(db).listCollections({}, { nameOnly: true }).toArray()).map((c) => String(c.name));
  } catch {
    return { ...base, status: 'fail', detail: `Les collections de la base ${q(db)} n’ont pas pu être listées sur la destination.` };
  }
  if (names.length > 0) {
    return {
      ...base,
      status: 'fail',
      detail: `La base de destination ${q(db)} contient déjà ${plural(names.length, 'collection ou vue', 'collections ou vues')} : ${listNames(names.sort())}. Choisir une base nouvelle et vide : DataBridge n’écrase jamais des données existantes.`,
    };
  }
  try {
    const reply = (await client.db('admin').command({ listDatabases: 1, nameOnly: true, authorizedDatabases: true })) as {
      databases?: { name: string }[];
    };
    const clash = (reply.databases ?? []).find((d) => d.name !== db && d.name.toLowerCase() === db.toLowerCase());
    if (clash) {
      return {
        ...base,
        status: 'fail',
        detail: `Une base nommée ${q(clash.name)} existe déjà sur la destination avec une casse différente de ${q(db)} : MongoDB n’autorise pas les deux.`,
      };
    }
  } catch {
    /* listDatabases refusé : la comparaison de casse est ignorée */
  }
  return { ...base, status: 'pass', detail: `La base ${q(db)} n’existe pas encore ou est vide.` };
}

/** Contrôle à blanc complet : ouvre les sessions, contrôle, ferme. */
export async function runPreflight(plan: MigrationPlan, deps: PreflightDeps = defaultPreflightDeps()): Promise<PreflightResult> {
  const sides = await openMigrationSides(plan, deps);
  try {
    return await runPreflightChecks(plan, sides, deps);
  } finally {
    await sides.close();
  }
}

