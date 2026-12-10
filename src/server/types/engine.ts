import type { BackupRecord, BackupRequest, RestoreExpectation, RestoreRequest } from './backup';
import type { ConnectionProfile, ConnectionSecret } from './connection';
import type { MigrationPlan, OperationContext } from './operation';
import type { CompareReport, CompareRequest, DryRunReport, VerificationReport } from './reports';

export type EngineKind = 'mongodb'; // futur : 'postgresql' | 'mysql' | 'redis'

export interface EngineCapabilities {
  nativeDump: boolean;
  namespaceRename: boolean;
  serverHash: boolean;
  changeStreams: boolean;
}

/**
 * Moteur d'une famille de bases (cf. ARCHITECTURE C). Deux niveaux distincts :
 * - `open` : session de LECTURE (exploration, identité, droits) ;
 * - fournisseurs `migration` / `backup` / `compare` : EXÉCUTEURS qui tournent à l'intérieur
 *   d'une opération déjà admise par le registre. Le `OperationContext` reçu porte l'annulation,
 *   le journal, les étapes, la progression et le dossier temporaire privé. Validation des
 *   demandes, contrôles à blanc enregistrés, verrous, idempotence et file d'attente restent
 *   dans les services (indépendants du moteur), qui appellent ces exécuteurs.
 * Un futur moteur (PostgreSQL, MySQL, Redis…) implémente cette interface sans toucher au
 * registre ni aux routes ; `capabilities` décrit ce qu'il sait faire.
 */
export interface DatabaseEngine {
  readonly kind: EngineKind;
  readonly capabilities: EngineCapabilities;
  open(profile: ConnectionProfile, secret: ConnectionSecret | null): Promise<EngineSession>;
  migration: MigrationProvider;
  backup: BackupProvider;
  compare: CompareProvider;
}

export interface EngineSession {
  /** Version, topologie, FCV si lisible. */
  serverInfo(): Promise<ServerInfo>;
  /** Identité utilisée pour détecter « même base physique » (cf. ARCHITECTURE F). */
  identity(): Promise<ServerIdentity>;
  listDatabases(): Promise<DatabaseSummary[]>;
  /** Type, options, validateur, nombre de documents, tailles, index. */
  listCollections(db: string): Promise<CollectionSummary[]>;
  isDatabaseEmpty(db: string): Promise<boolean>;
  checkPrivileges(db: string, need: 'read' | 'write'): Promise<PrivilegeCheck>;
  close(): Promise<void>;
}

export interface MigrationProvider {
  preflight(p: MigrationPlan): Promise<DryRunReport>;
  execute(p: MigrationPlan, ctx: OperationContext): Promise<VerificationReport>;
}

export interface BackupProvider {
  /** Sauvegarde vers une archive (fichier privé), enregistrée et renvoyée. Lecture seule côté base. */
  dump(r: BackupRequest, ctx: OperationContext): Promise<BackupRecord>;
  /**
   * Restauration vers une base NEUVE (vide). `expect` : contrôle à blanc accepté par
   * l'utilisateur, à retrouver à l'identique (empreinte du plan, SHA-256 de l'archive).
   */
  restore(r: RestoreRequest, ctx: OperationContext, expect?: RestoreExpectation): Promise<VerificationReport>;
}

export interface CompareProvider {
  compare(r: CompareRequest, ctx: OperationContext): Promise<CompareReport>;
}

/* ------------------------------------------------------------------ */
/* Types référencés par les interfaces ci-dessus                       */
/* ------------------------------------------------------------------ */

export type ServerTopology = 'standalone' | 'replicaSet' | 'sharded' | 'unknown';

export interface ServerVersion {
  /** Chaîne brute renvoyée par le serveur, ex. "8.0.4". */
  raw: string;
  major: number;
  minor: number;
  patch: number;
}

export interface ServerInfo {
  version: ServerVersion;
  topology: ServerTopology;
  /** featureCompatibilityVersion, `null` si illisible (droits, Atlas). */
  fcv: string | null;
  /** Ex. "wiredTiger" ; `null` si inconnu. */
  storageEngine: string | null;
  maxWireVersion: number | null;
  /** Hébergé sur MongoDB Atlas (détecté par le nom d'hôte). */
  atlas: boolean;
}

/** Identité d'un serveur ou cluster, issue de `hello` puis résolution DNS. */
export interface ServerIdentity {
  setName: string | null;
  /** `hosts` de `hello`, triés. */
  hosts: string[];
  me: string | null;
  primary: string | null;
  /** `topologyVersion.processId` en hexadécimal. */
  processId: string | null;
  /** `electionId` en hexadécimal. */
  electionId: string | null;
  /** `msg === 'isdbgrid'` (mongos). */
  isMongos: boolean;
  /** Hôtes résolus (SRV puis A/AAAA), normalisés en `ip:port`, bouclage normalisé, triés. */
  resolvedHosts: string[];
  /** ISO 8601 de la capture. */
  capturedAt: string;
}

export interface DatabaseSummary {
  name: string;
  /** Octets sur disque, `null` si non communiqué. */
  sizeOnDisk: number | null;
  empty: boolean | null;
  /** Nombre de collections si déjà connu. */
  collectionCount?: number;
}

export type CollectionType = 'collection' | 'view' | 'timeseries';

export interface IndexSummary {
  name: string;
  key: Record<string, number | string>;
  unique?: boolean;
  sparse?: boolean;
  hidden?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: Record<string, unknown>;
  collation?: Record<string, unknown>;
  /** Autres options (weights, 2dsphereIndexVersion…), sans `v` ni `ns`. */
  options: Record<string, unknown>;
}

export interface CollectionSummary {
  name: string;
  type: CollectionType;
  /** Options de création, sans `uuid`. */
  options: Record<string, unknown>;
  validator: Record<string, unknown> | null;
  /** `null` pour une vue ou si illisible. */
  count: number | null;
  dataSize: number | null;
  storageSize: number | null;
  totalIndexSize: number | null;
  indexes: IndexSummary[];
}

export type PrivilegeAction =
  | 'find'
  | 'listCollections'
  | 'listIndexes'
  | 'insert'
  | 'createCollection'
  | 'createIndex'
  | 'bypassDocumentValidation'
  | 'changeStream'
  | 'dbHash';

export interface PrivilegeCheck {
  db: string;
  need: 'read' | 'write';
  /** `warn` quand les droits ne sont pas lisibles (Atlas) : jamais `pass` par défaut. */
  status: 'pass' | 'warn' | 'fail';
  /** Les droits ont-ils pu être lus (`connectionStatus {showPrivileges:true}`) ? */
  readable: boolean;
  required: PrivilegeAction[];
  missing: PrivilegeAction[];
  detail: string;
}
