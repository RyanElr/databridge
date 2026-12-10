import path from 'node:path';
import type { ReadPreferenceMode } from '../types';
import { checkCollectionName, checkDbName } from '../validation/names';

/**
 * Construction des arguments de mongodump / mongorestore par LISTE BLANCHE TYPÉE
 * (cf. ARCHITECTURE F). Aucune chaîne libre : chaque argument a la forme `--option=valeur`
 * ou `--option`, avec une option prise dans la liste ci-dessous, et une valeur validée.
 * La valeur étant collée à l'option par `=`, elle ne peut jamais être lue comme une option,
 * même si elle commence par `-` (vérifié avec mongodump / mongorestore 100.16.1).
 *
 * Le résultat est « marqué » (`BuiltToolArgs`) : `runner.ts` n'accepte que ce type.
 */

export type ToolKind = 'mongodump' | 'mongorestore';

declare const builtArgsBrand: unique symbol;

export interface BuiltToolArgs {
  readonly tool: ToolKind;
  readonly args: readonly string[];
  readonly [builtArgsBrand]: true;
}

export class ToolArgsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolArgsError';
  }
}

/** Options autorisées : `value` = forme `--opt=valeur`, `flag` = forme `--opt` seule. */
export const ALLOWED_OPTIONS: Readonly<Record<ToolKind, Readonly<Record<string, 'value' | 'flag'>>>> = Object.freeze({
  mongodump: Object.freeze({
    config: 'value',
    db: 'value',
    archive: 'value',
    gzip: 'flag',
    collection: 'value',
    excludeCollection: 'value',
    readPreference: 'value',
    numParallelCollections: 'value',
  }),
  mongorestore: Object.freeze({
    config: 'value',
    archive: 'value',
    gzip: 'flag',
    nsInclude: 'value',
    nsFrom: 'value',
    nsTo: 'value',
    stopOnError: 'flag',
    bypassDocumentValidation: 'flag',
    writeConcern: 'value',
    numInsertionWorkersPerCollection: 'value',
  }),
});

/** Interdits explicites (vérifiés en plus de la liste blanche). */
export const FORBIDDEN_OPTIONS: readonly string[] = [
  '--drop',
  '--preserveUUID',
  '--uri',
  '--password',
  '-p',
  '--host',
  '-h',
  '--port',
  '--username',
  '-u',
  '--oplogReplay',
  '--oplog',
  '--noIndexRestore',
  '--noOptionsRestore',
  '--restoreDbUsersAndRoles',
  '--dumpDbUsersAndRoles',
  '--query',
  '-q',
  '--queryFile',
  '--dir',
  '--out',
  '-o',
  '--fixDottedHashIndex',
  '--authenticationDatabase',
  '--sslPEMKeyPassword',
  '--tlsCertificateKeyFilePassword',
];

export const READ_PREFERENCES: readonly ReadPreferenceMode[] = [
  'primary',
  'primaryPreferred',
  'secondary',
  'secondaryPreferred',
  'nearest',
];

export const MAX_PARALLEL = 16;

export type WriteConcernMode = 'majority' | 'w1';

export interface DumpArgsInput {
  /** Fichier `--config` (chemin absolu, cf. toolConfigFile.ts). */
  configFile: string;
  /** Archive à produire (chemin absolu). */
  archiveFile: string;
  db: string;
  /**
   * `'all'` : toute la base. Sinon collections retenues parmi `available` (liste des
   * collections existantes, lue juste avant) : une seule → `--collection`, plusieurs →
   * un `--excludeCollection` par collection non retenue.
   */
  selection: 'all' | { selected: readonly string[]; available: readonly string[] };
  readPreference?: ReadPreferenceMode;
  numParallelCollections?: number;
}

export interface RestoreArgsInput {
  configFile: string;
  archiveFile: string;
  /** Base telle qu'elle figure dans l'archive (`--nsFrom`). */
  sourceDb: string;
  /** Base de destination (`--nsTo`), soumise aux règles de nommage de destination. */
  targetDb: string;
  /** `'all'` : toutes les collections de `sourceDb` (jamais les autres bases de l'archive). */
  collections: 'all' | readonly string[];
  /** `majority` (replica set, défaut) ou `w1` (serveur autonome). */
  writeConcern?: WriteConcernMode;
  numInsertionWorkersPerCollection?: number;
}

// ---------------------------------------------------------------------------
// Validation des valeurs

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
/**
 * Une URI ne doit jamais figurer dans les arguments (le runner le vérifie aussi). Un nom
 * de collection contenant `mongodb://` est légal pour MongoDB mais refusé ici.
 */
const URI_RE = /mongodb(?:\+srv)?:\/\//i;

function assertAbsoluteFile(value: string, what: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new ToolArgsError(`${what} : chemin invalide.`);
  }
  if (CONTROL_RE.test(value)) throw new ToolArgsError(`${what} : caractères de contrôle interdits.`);
  if (!path.isAbsolute(value)) throw new ToolArgsError(`${what} : un chemin absolu est attendu.`);
  return path.normalize(value);
}

function assertDb(value: string, role: 'source' | 'destination'): string {
  const r = checkDbName(value, role);
  if (!r.ok) throw new ToolArgsError(r.reason ?? 'Nom de base invalide.');
  return value;
}

function assertCollections(list: readonly string[], db: string, what: string): string[] {
  if (!Array.isArray(list) || list.length === 0) throw new ToolArgsError(`${what} : liste vide.`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of list) {
    if (typeof c === 'string' && URI_RE.test(c)) throw new ToolArgsError('Nom de collection non pris en charge.');
    const r = checkCollectionName(c, db);
    if (!r.ok) throw new ToolArgsError(r.reason ?? 'Nom de collection invalide.');
    if (seen.has(c)) throw new ToolArgsError(`${what} : collection en double.`);
    seen.add(c);
    out.push(c);
  }
  return out;
}

function assertInt(value: number | undefined, what: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > MAX_PARALLEL) {
    throw new ToolArgsError(`${what} : un entier entre 1 et ${MAX_PARALLEL} est attendu.`);
  }
  return value;
}

/**
 * Échappe un nom pour un motif `--nsInclude` / `--nsFrom` / `--nsTo` : `\` et `*` sont
 * précédés de `\` (vérifié avec mongorestore 100.16.1). `$` est refusé : mongorestore
 * le rejette même échappé dans les motifs d'inclusion (« '$' is not allowed in
 * include/exclude patterns ») et l'interprète comme variable dans `--nsFrom`/`--nsTo`.
 */
export function escapeNsPattern(value: string): string {
  if (value.includes('$')) throw new ToolArgsError('Caractère « $ » interdit dans un motif d’espace de noms.');
  return value.replace(/[\\*]/g, (c) => `\\${c}`);
}

// ---------------------------------------------------------------------------
// Contrôle final (défense en profondeur)

/** Nom d'option d'un argument (`--db=x` → `db`), `null` si l'argument n'a pas la forme attendue. */
export function optionName(arg: string): string | null {
  const m = /^--([A-Za-z][A-Za-z0-9]*)(=|$)/.exec(arg);
  return m ? (m[1] ?? null) : null;
}

/**
 * Vérifie qu'une liste d'arguments ne contient que des options de la liste blanche, sous
 * la bonne forme, et aucune option interdite. Lève `ToolArgsError` sinon.
 */
export function assertArgsAllowed(tool: ToolKind, args: readonly string[]): void {
  const allowed = ALLOWED_OPTIONS[tool];
  for (const arg of args) {
    if (typeof arg !== 'string' || CONTROL_RE.test(arg) || URI_RE.test(arg)) {
      throw new ToolArgsError('Argument invalide.');
    }
    const name = optionName(arg);
    if (name === null) throw new ToolArgsError('Argument absent de la liste autorisée.');
    const form = allowed[name];
    if (form === undefined || !Object.hasOwn(allowed, name)) throw new ToolArgsError(`Option non autorisée : --${name}.`);
    const hasValue = arg.length > name.length + 2;
    if (form === 'flag' && hasValue) throw new ToolArgsError(`--${name} n’accepte pas de valeur.`);
    if (form === 'value' && (!hasValue || arg.length === name.length + 3)) {
      throw new ToolArgsError(`--${name} exige une valeur.`);
    }
    const head = arg.split('=', 1)[0] ?? '';
    if (FORBIDDEN_OPTIONS.some((f) => f.toLowerCase() === head.toLowerCase())) {
      throw new ToolArgsError(`Option interdite : ${head}.`);
    }
  }
}

function brand(tool: ToolKind, args: string[]): BuiltToolArgs {
  assertArgsAllowed(tool, args);
  return Object.freeze({ tool, args: Object.freeze([...args]) }) as unknown as BuiltToolArgs;
}

// ---------------------------------------------------------------------------
// Constructeurs

export function buildDumpArgs(input: DumpArgsInput): BuiltToolArgs {
  const config = assertAbsoluteFile(input.configFile, 'Fichier de configuration');
  const archive = assertAbsoluteFile(input.archiveFile, 'Archive');
  const db = assertDb(input.db, 'source');
  const args = [`--config=${config}`, `--db=${db}`, `--archive=${archive}`, '--gzip'];

  if (input.selection !== 'all') {
    const selected = assertCollections(input.selection.selected, db, 'Collections sélectionnées');
    const available = assertCollections(input.selection.available, db, 'Collections disponibles');
    const availableSet = new Set(available);
    const missing = selected.find((c) => !availableSet.has(c));
    if (missing !== undefined) throw new ToolArgsError('Une collection sélectionnée est absente de la base source.');
    if (selected.length === 1) {
      args.push(`--collection=${selected[0]}`);
    } else {
      const keep = new Set(selected);
      for (const c of available) if (!keep.has(c)) args.push(`--excludeCollection=${c}`);
    }
  }

  if (input.readPreference !== undefined) {
    if (!READ_PREFERENCES.includes(input.readPreference)) throw new ToolArgsError('readPreference invalide.');
    args.push(`--readPreference=${input.readPreference}`);
  }
  const npc = assertInt(input.numParallelCollections, 'numParallelCollections');
  if (npc !== undefined) args.push(`--numParallelCollections=${npc}`);
  return brand('mongodump', args);
}

export function buildRestoreArgs(input: RestoreArgsInput): BuiltToolArgs {
  const config = assertAbsoluteFile(input.configFile, 'Fichier de configuration');
  const archive = assertAbsoluteFile(input.archiveFile, 'Archive');
  const src = assertDb(input.sourceDb, 'source');
  const dst = assertDb(input.targetDb, 'destination');
  const args = [`--config=${config}`, `--archive=${archive}`, '--gzip'];

  // Toujours au moins un --nsInclude : une archive importée peut contenir d'autres bases,
  // qui seraient sinon restaurées sous leur nom d'origine.
  if (input.collections === 'all') {
    args.push(`--nsInclude=${escapeNsPattern(src)}.*`);
  } else {
    for (const c of assertCollections(input.collections, src, 'Collections')) {
      args.push(`--nsInclude=${escapeNsPattern(src)}.${escapeNsPattern(c)}`);
    }
  }
  args.push(`--nsFrom=${escapeNsPattern(src)}.*`, `--nsTo=${escapeNsPattern(dst)}.*`);
  args.push('--stopOnError', '--bypassDocumentValidation');
  const wc = input.writeConcern ?? 'majority';
  if (wc !== 'majority' && wc !== 'w1') throw new ToolArgsError('writeConcern invalide.');
  args.push(wc === 'majority' ? '--writeConcern={w:"majority"}' : '--writeConcern={w:1}');
  const workers = assertInt(input.numInsertionWorkersPerCollection, 'numInsertionWorkersPerCollection');
  if (workers !== undefined) args.push(`--numInsertionWorkersPerCollection=${workers}`);
  return brand('mongorestore', args);
}
