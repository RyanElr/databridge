import { describe, expect, it } from 'vitest';
import {
  ALLOWED_OPTIONS,
  assertArgsAllowed,
  buildDumpArgs,
  buildRestoreArgs,
  escapeNsPattern,
  FORBIDDEN_OPTIONS,
  optionName,
  ToolArgsError,
  type BuiltToolArgs,
  type DumpArgsInput,
  type RestoreArgsInput,
  type ToolKind,
} from '@/server/process/argBuilder';

const CFG = '/data/tmp/op1/tool-abc.yaml';
const ARCHIVE = '/data/backups/op1.archive.gz';

/** Interdits de l'architecture (F), en plus de la liste du module. */
const MUST_NEVER_APPEAR = [
  '--drop',
  '--preserveUUID',
  '--uri',
  '--password',
  '-p',
  '--host',
  '--username',
  '--oplogReplay',
  '--oplog',
  '--noIndexRestore',
  '--noOptionsRestore',
  '--restoreDbUsersAndRoles',
  '--dumpDbUsersAndRoles',
  '--query',
  '--dir',
  '--out',
  '--fixDottedHashIndex',
];

const HOSTILE_NAMES = [
  'dbx_test_ok',
  '-drop',
  '--drop',
  '--uri=mongodb://u:p@h',
  '-p',
  '--password=hunter2',
  '--oplog',
  ' leading space',
  'a b',
  'we ird*"c\\b',
  "q'uote",
  'x$y',
  '$where',
  '*',
  'a=b',
  'a.b',
  'trailing\\',
  'tab\there',
  'nl\nhere',
  'nul\0here',
  'é accentué',
  '',
  '--archive',
  '-',
  '--',
];

const DB_NAMES = ['dbx_test_src', '-drop', '--uri', '-p', "o'k", 'a*b', 'a b', 'a$b', 'a"b', 'admin', '', 'é'];

const NEVER = new Set([...MUST_NEVER_APPEAR, ...FORBIDDEN_OPTIONS]);

/**
 * Vérifie, comme le ferait l'analyseur d'options de l'outil (un argument = un jeton),
 * que chaque argument est `--option` ou `--option=valeur` avec une option autorisée.
 * Renvoie la liste des violations (vide si sûr) : contrôles en JavaScript simple, pour que
 * les tests combinatoires (des dizaines de milliers de constructions) vérifient EXACTEMENT
 * les mêmes propriétés sans le coût d'un `expect` par argument.
 */
function safetyViolations(built: BuiltToolArgs, tool: ToolKind): string[] {
  const out: string[] = [];
  const bad = (why: string, arg: string) => out.push(`${why}: ${JSON.stringify(arg)}`);
  if (built.tool !== tool) out.push(`tool ${built.tool} instead of ${tool}`);
  const allowed = ALLOWED_OPTIONS[tool];
  for (const arg of built.args) {
    if (!arg.startsWith('--')) bad('not an option', arg);
    const name = optionName(arg);
    if (name === null) {
      bad('unparsable option', arg);
      continue;
    }
    if (!Object.hasOwn(allowed, name)) bad('option not allowed', arg);
    const head = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (NEVER.has(head)) bad('forbidden option', arg);
    if (/[\u0000-\u001f]/.test(arg)) bad('control character', arg);
    if (/mongodb(\+srv)?:\/\//.test(arg)) bad('URI in argument', arg);
    if (allowed[name] === 'value') {
      if (!(arg.length > name.length + 3)) bad('empty value', arg);
    } else if (arg !== `--${name}`) {
      bad('flag with a value', arg);
    }
  }
  // Toujours un --config et une --archive avec fichier.
  if (built.args.filter((a) => a.startsWith('--config=')).length !== 1) out.push('not exactly one --config=');
  if (built.args.filter((a) => a.startsWith('--archive=')).length !== 1) out.push('not exactly one --archive=');
  if (built.args.includes('--archive')) out.push('bare --archive');
  return out;
}

/** Construit ; seule une `ToolArgsError` est un refus acceptable (toute autre erreur remonte). */
function tryBuild<T>(fn: () => T): T | ToolArgsError {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ToolArgsError) return err;
    throw err;
  }
}

function subsets<T>(list: readonly T[], max: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i++) {
    out.push([list[i] as T]);
    for (let j = i + 1; j < Math.min(list.length, i + max); j++) out.push([list[i] as T, list[j] as T]);
  }
  return out;
}

describe('safetyViolations (oracle des tests combinatoires)', () => {
  it('détecte chaque catégorie de violation (oracle non vide)', () => {
    const fake = (args: string[]) => ({ tool: 'mongorestore', args }) as unknown as BuiltToolArgs;
    const ok = [`--config=${CFG}`, `--archive=${ARCHIVE}`];
    expect(safetyViolations(fake(ok), 'mongorestore')).toEqual([]);
    for (const extra of ['--drop', '-p', 'positional', '--uri=x', '--nsInclude=a\nb', '--nsInclude=mongodb://h', '--gzip=1', '--nsInclude=']) {
      expect(safetyViolations(fake([...ok, extra]), 'mongorestore'), extra).not.toEqual([]);
    }
    expect(safetyViolations(fake([`--config=${CFG}`]), 'mongorestore')).not.toEqual([]);
    expect(safetyViolations(fake([...ok, '--archive']), 'mongorestore')).not.toEqual([]);
    expect(safetyViolations(fake(ok), 'mongodump')).not.toEqual([]);
  });
});

describe('argBuilder : mongodump', () => {
  it('produit la forme attendue (base entière)', () => {
    const built = buildDumpArgs({ configFile: CFG, archiveFile: ARCHIVE, db: 'dbx_test_a', selection: 'all' });
    expect(built.args).toEqual([`--config=${CFG}`, '--db=dbx_test_a', `--archive=${ARCHIVE}`, '--gzip']);
  });

  it('une seule collection : --collection ; plusieurs : --excludeCollection des autres', () => {
    const one = buildDumpArgs({
      configFile: CFG,
      archiveFile: ARCHIVE,
      db: 'd',
      selection: { selected: ['-dash'], available: ['-dash', 'b'] },
    });
    expect(one.args).toContain('--collection=-dash');
    const many = buildDumpArgs({
      configFile: CFG,
      archiveFile: ARCHIVE,
      db: 'd',
      selection: { selected: ['a', 'b'], available: ['a', 'b', 'we ird*"c\\b', 'z'] },
      readPreference: 'secondaryPreferred',
      numParallelCollections: 2,
    });
    expect(many.args).toEqual([
      `--config=${CFG}`,
      '--db=d',
      `--archive=${ARCHIVE}`,
      '--gzip',
      '--excludeCollection=we ird*"c\\b',
      '--excludeCollection=z',
      '--readPreference=secondaryPreferred',
      '--numParallelCollections=2',
    ]);
  });

  it('refuse une collection absente, des doublons, des réglages hors bornes', () => {
    const base: DumpArgsInput = { configFile: CFG, archiveFile: ARCHIVE, db: 'd', selection: 'all' };
    expect(() => buildDumpArgs({ ...base, selection: { selected: ['x'], available: ['a'] } })).toThrow(ToolArgsError);
    expect(() => buildDumpArgs({ ...base, selection: { selected: ['a', 'a'], available: ['a'] } })).toThrow(ToolArgsError);
    expect(() => buildDumpArgs({ ...base, numParallelCollections: 0 })).toThrow(ToolArgsError);
    expect(() => buildDumpArgs({ ...base, numParallelCollections: 1.5 })).toThrow(ToolArgsError);
    expect(() => buildDumpArgs({ ...base, readPreference: '--drop' as never })).toThrow(ToolArgsError);
    expect(() => buildDumpArgs({ ...base, configFile: 'relatif.yaml' })).toThrow(ToolArgsError);
    expect(() => buildDumpArgs({ ...base, archiveFile: '/a\nb' })).toThrow(ToolArgsError);
  });

  it('aucune combinaison d’entrées hostiles ne produit un argument interdit', () => {
    let built = 0;
    let refused = 0;
    const violations: string[] = [];
    for (const db of DB_NAMES) {
      for (const sel of subsets(HOSTILE_NAMES, 3)) {
        for (const tuning of [{}, { readPreference: 'nearest' as const, numParallelCollections: 4 }]) {
          const r = tryBuild(() =>
            buildDumpArgs({
              configFile: CFG,
              archiveFile: ARCHIVE,
              db,
              selection: { selected: sel, available: [...new Set([...sel, 'autre', '-x'])] },
              ...tuning,
            }),
          );
          if (r instanceof ToolArgsError) {
            refused++;
            continue;
          }
          built++;
          const ctx = JSON.stringify({ db, sel, tuning });
          for (const v of safetyViolations(r, 'mongodump')) violations.push(`${ctx} ${v}`);
          // Chaque nom de collection n'apparaît QUE comme valeur collée à une option autorisée.
          for (const c of sel) {
            if (sel.length === 1 && !r.args.includes(`--collection=${c}`)) violations.push(`${ctx} missing --collection=${c}`);
            if (sel.length > 1 && r.args.includes(`--excludeCollection=${c}`)) violations.push(`${ctx} selected ${c} excluded`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
    expect(built).toBeGreaterThan(100);
    expect(refused).toBeGreaterThan(100);
  });
});

describe('argBuilder : mongorestore', () => {
  const base: RestoreArgsInput = {
    configFile: CFG,
    archiveFile: ARCHIVE,
    sourceDb: 'dbx_test_src',
    targetDb: 'dbx_test_dst',
    collections: 'all',
  };

  it('produit la forme attendue (toutes les collections de la base source seulement)', () => {
    expect(buildRestoreArgs(base).args).toEqual([
      `--config=${CFG}`,
      `--archive=${ARCHIVE}`,
      '--gzip',
      '--nsInclude=dbx_test_src.*',
      '--nsFrom=dbx_test_src.*',
      '--nsTo=dbx_test_dst.*',
      '--stopOnError',
      '--bypassDocumentValidation',
      '--writeConcern={w:"majority"}',
    ]);
  });

  it('échappe \\ et * dans les motifs, w:1 en autonome, workers', () => {
    const built = buildRestoreArgs({
      ...base,
      collections: ['we ird*"c\\b', '-dash'],
      writeConcern: 'w1',
      numInsertionWorkersPerCollection: 3,
    });
    expect(built.args).toContain('--nsInclude=dbx_test_src.we ird\\*"c\\\\b');
    expect(built.args).toContain('--nsInclude=dbx_test_src.-dash');
    expect(built.args).toContain('--writeConcern={w:1}');
    expect(built.args).toContain('--numInsertionWorkersPerCollection=3');
    expect(built.args.filter((a) => a.startsWith('--nsInclude=')).length).toBe(2);
  });

  it('escapeNsPattern : \\ et * échappés, $ refusé', () => {
    expect(escapeNsPattern('a*b\\c')).toBe('a\\*b\\\\c');
    expect(escapeNsPattern('plain-name')).toBe('plain-name');
    expect(() => escapeNsPattern('a$b')).toThrow(ToolArgsError);
  });

  it('refuse les noms de destination interdits et les bases système', () => {
    for (const bad of ['a*b', 'a b', 'a.b', 'a$b', 'a"b', 'admin', 'local', 'config', '', 'a/b', 'a\\b']) {
      expect(() => buildRestoreArgs({ ...base, targetDb: bad })).toThrow(ToolArgsError);
    }
    expect(() => buildRestoreArgs({ ...base, collections: [] })).toThrow(ToolArgsError);
    expect(() => buildRestoreArgs({ ...base, writeConcern: '--drop' as never })).toThrow(ToolArgsError);
  });

  it('aucune combinaison d’entrées hostiles ne produit un argument interdit', () => {
    let built = 0;
    let refused = 0;
    const violations: string[] = [];
    // Source et destination varient séparément (le produit complet est trop lent pour rien de plus).
    const pairs: [string, string][] = [
      ...DB_NAMES.map((d): [string, string] => [d, 'dbx_test_dst']),
      ...DB_NAMES.map((d): [string, string] => ['dbx_test_src', d]),
      ...DB_NAMES.map((d): [string, string] => [d, d]),
    ];
    for (const [src, dst] of pairs) {
      {
        for (const cols of [...subsets(HOSTILE_NAMES, 2), 'all' as const]) {
          for (const wc of ['majority', 'w1'] as const) {
            const r = tryBuild(() =>
              buildRestoreArgs({
                ...base,
                sourceDb: src,
                targetDb: dst,
                collections: cols,
                writeConcern: wc,
                numInsertionWorkersPerCollection: 2,
              }),
            );
            if (r instanceof ToolArgsError) {
              refused++;
              continue;
            }
            built++;
            const ctx = JSON.stringify({ src, dst, cols, wc });
            for (const v of safetyViolations(r, 'mongorestore')) violations.push(`${ctx} ${v}`);
            if (!r.args.includes('--stopOnError')) violations.push(`${ctx} no --stopOnError`);
            if (r.args.filter((a) => a.startsWith('--nsFrom=')).length !== 1) violations.push(`${ctx} not one --nsFrom`);
            if (r.args.filter((a) => a.startsWith('--nsTo=')).length !== 1) violations.push(`${ctx} not one --nsTo`);
            if (!r.args.some((a) => a.startsWith('--nsInclude='))) violations.push(`${ctx} no --nsInclude`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
    expect(built).toBeGreaterThan(100);
    expect(refused).toBeGreaterThan(100);
  });

  it('fuzzing : chaînes aléatoires hostiles', () => {
    // Générateur déterministe (LCG) pour un test reproductible.
    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const alphabet = ['-', '-', '=', ' ', '$', '*', '"', "'", '\\', '.', '/', '\n', '\0', 'a', 'p', 'u', 'r', 'i', 'é', '{', '}'];
    const randomName = () => {
      const len = 1 + Math.floor(rand() * 12);
      let s = '';
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(rand() * alphabet.length)];
      return s;
    };
    const violations: string[] = [];
    for (let i = 0; i < 3000; i++) {
      const names = [randomName(), randomName()];
      const dump = tryBuild(() =>
        buildDumpArgs({
          configFile: CFG,
          archiveFile: ARCHIVE,
          db: randomName(),
          selection: { selected: names.slice(0, 1 + (i % 2)), available: [...names, 'z'] },
        }),
      );
      if (!(dump instanceof ToolArgsError)) violations.push(...safetyViolations(dump, 'mongodump'));
      const restore = tryBuild(() =>
        buildRestoreArgs({ ...base, sourceDb: randomName(), targetDb: randomName(), collections: names }),
      );
      if (!(restore instanceof ToolArgsError)) violations.push(...safetyViolations(restore, 'mongorestore'));
    }
    expect(violations).toEqual([]);
  });
});

describe('assertArgsAllowed (contrôle final)', () => {
  it('rejette toute option hors liste blanche ou mal formée', () => {
    const bad: [ToolKind, string[]][] = [
      ['mongorestore', ['--drop']],
      ['mongorestore', ['--preserveUUID']],
      ['mongodump', ['--uri=mongodb://x']],
      ['mongodump', ['-p']],
      ['mongodump', ['--password=x']],
      ['mongodump', ['--host=h']],
      ['mongodump', ['--username=u']],
      ['mongodump', ['--oplog']],
      ['mongorestore', ['--oplogReplay']],
      ['mongodump', ['--query={}']],
      ['mongodump', ['--out=/x']],
      ['mongorestore', ['--dir=/x']],
      ['mongodump', ['--archive']],
      ['mongodump', ['--archive=']],
      ['mongodump', ['--db', 'x']],
      ['mongodump', ['--gzip=1']],
      ['mongodump', ['--nsInclude=a.*']],
      ['mongorestore', ['--db=x']],
      ['mongodump', ['--constructor=x']],
      ['mongodump', ['--db=a\nb']],
    ];
    for (const [tool, args] of bad) expect(() => assertArgsAllowed(tool, args), args.join(' ')).toThrow(ToolArgsError);
  });

  it('les interdits de l’architecture ne sont pas dans la liste blanche', () => {
    for (const tool of ['mongodump', 'mongorestore'] as const) {
      for (const f of MUST_NEVER_APPEAR) {
        const name = f.replace(/^-+/, '');
        expect(Object.hasOwn(ALLOWED_OPTIONS[tool], name)).toBe(false);
      }
    }
  });
});
