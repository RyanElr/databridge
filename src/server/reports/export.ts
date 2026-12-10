import { redact } from '../security/redact';
import type {
  CheckResult,
  CompareCollectionResult,
  CompareReport,
  DryRunReport,
  ReportKind,
  StoredReport,
  VerificationReport,
} from '../types';

/**
 * Export des rapports enregistrés (contrôle à blanc, vérification, comparaison)
 * en JSON, Markdown ou CSV. Les rapports ne contiennent jamais de valeur de document
 * ni de secret ; par sécurité, chaque export passe en plus par `redact()`.
 */

export type ExportFormat = 'json' | 'md' | 'csv';

export interface ExportedReport {
  body: string;
  contentType: string;
  fileName: string;
}

const CONTENT_TYPES: Record<ExportFormat, string> = {
  json: 'application/json; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
};

/** Vue publique d'un rapport enregistré. */
export interface ReportView {
  id: string;
  opId: string | null;
  kind: ReportKind;
  result: string | null;
  planHash: string | null;
  createdAt: string;
  report: unknown;
}

export function toReportView(meta: StoredReport): ReportView {
  let report: unknown = null;
  try {
    report = JSON.parse(redact(meta.json));
  } catch {
    report = null;
  }
  return {
    id: meta.id,
    opId: meta.opId,
    kind: meta.kind,
    result: meta.result,
    planHash: meta.planHash,
    createdAt: meta.createdAt,
    report,
  };
}

export function exportFileName(view: Pick<ReportView, 'id' | 'kind'>, format: ExportFormat): string {
  const safeId = view.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'report';
  return `databridge-${view.kind}-${safeId}.${format}`;
}

/** En-tête Content-Disposition (nom ASCII sûr). */
export function contentDisposition(fileName: string): string {
  return `attachment; filename="${fileName.replace(/[^A-Za-z0-9._-]/g, '_')}"`;
}

export function exportReport(view: ReportView, format: ExportFormat): ExportedReport {
  let body: string;
  if (format === 'json') body = `${JSON.stringify(view, null, 2)}\n`;
  else if (format === 'md') body = toMarkdown(view);
  else body = toCsv(view);
  return { body: redact(body), contentType: CONTENT_TYPES[format], fileName: exportFileName(view, format) };
}

/* ------------------------------------------------------------------ */
/* Outils communs                                                      */
/* ------------------------------------------------------------------ */

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function arr<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

/** Cellule Markdown : pas de retour à la ligne, `|` échappé. */
function md(v: unknown): string {
  if (v === undefined || v === null || v === '') return '—';
  return String(v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

/** Bloc de code en ligne sûr (pour les `_id` EJSON et les chemins). */
function code(v: string): string {
  const clean = v.replace(/\r?\n/g, ' ');
  const ticks = clean.includes('`') ? '``' : '`';
  return `${ticks}${ticks === '``' ? ' ' : ''}${clean}${ticks === '``' ? ' ' : ''}${ticks}`;
}

function table(headers: string[], rows: unknown[][]): string {
  if (rows.length === 0) return '_Aucun._\n';
  const head = `| ${headers.join(' | ')} |\n| ${headers.map(() => '---').join(' | ')} |\n`;
  return head + rows.map((r) => `| ${r.map(md).join(' | ')} |`).join('\n') + '\n';
}

function yesNo(v: unknown): string {
  return v === true ? 'oui' : v === false ? 'non' : '—';
}

/* Libellés français des valeurs codées (les exports sont lus tels quels, sans l'interface). */

const STATUS_LABELS: Record<string, string> = {
  pass: 'réussi',
  warn: 'avertissement',
  fail: 'échoué',
  skipped: 'non effectué',
};

const RESULT_LABELS: Record<string, string> = {
  passed: 'réussie',
  failed: 'échouée',
  not_run: 'non effectuée',
  ready: 'prête',
  blocked: 'bloquée',
  identical: 'identiques',
  different: 'différentes',
  unverified: 'non vérifiées',
};

const SOURCE_UNCHANGED_LABELS: Record<string, string> = {
  yes: 'oui',
  changed: 'non (modifiée)',
  unknown: 'inconnu',
};

const PRESENCE_LABELS: Record<string, string> = { both: 'les deux', onlyA: 'A seulement', onlyB: 'B seulement' };
const HASH_LABELS: Record<string, string> = { equal: 'égale', different: 'différente', unavailable: 'indisponible' };
const CONTENT_CHECK_LABELS: Record<string, string> = { hash: 'empreinte (dbHash)', deep: 'document par document', none: 'rien à comparer' };
const SAMPLE_KIND_LABELS: Record<string, string> = {
  missingInA: 'absent de A',
  missingInB: 'absent de B',
  different: 'différent',
};
const LEVEL_LABELS: Record<string, string> = { quick: 'rapide', hash: 'empreinte (dbHash)', deep: 'document par document' };
const TYPE_LABELS: Record<string, string> = { collection: 'collection', view: 'vue', timeseries: 'série temporelle' };

/** Libellé d'une valeur codée ; valeur brute si inconnue, `undefined` conservé. */
function label(map: Record<string, string>, v: unknown): unknown {
  return typeof v === 'string' && Object.hasOwn(map, v) ? map[v] : v;
}

/** Booléen en `oui` / `non` (CSV et Markdown) ; `null` : `inconnu`. */
function bool(v: unknown): unknown {
  return v === true ? 'oui' : v === false ? 'non' : v === null ? 'inconnu' : v;
}

/** Séparateur des listes dans une cellule (jamais `;` ni `,`, séparateurs de colonnes des tableurs). */
export const CSV_LIST_SEPARATOR = ' | ';

/**
 * Cellule CSV : TOUJOURS entre guillemets (un tableur réglé sur `;` comme séparateur ne peut
 * pas couper une cellule et faire d'un morceau une formule), guillemets doublés, et
 * neutralisation des formules en tête de cellule (=, +, -, @, tabulation, retour chariot).
 */
export function csvCell(v: unknown): string {
  if (v === undefined || v === null) return '""';
  let s = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function csvList(values: readonly unknown[] | undefined): string {
  return (values ?? []).map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(CSV_LIST_SEPARATOR);
}

function csv(headers: string[], rows: unknown[][]): string {
  return [headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/* ------------------------------------------------------------------ */
/* Markdown                                                            */
/* ------------------------------------------------------------------ */

function headerLines(view: ReportView, title: string): string[] {
  return [
    `# ${title}`,
    '',
    `- Rapport\u00a0: ${code(view.id)}`,
    `- Opération\u00a0: ${view.opId ? code(view.opId) : '—'}`,
    `- Résultat\u00a0: **${md(label(RESULT_LABELS, view.result))}**`,
    `- Créé le\u00a0: ${md(view.createdAt)}`,
    ...(view.planHash ? [`- Empreinte du plan\u00a0: ${code(view.planHash)}`] : []),
    '',
  ];
}

function checksMd(checks: CheckResult[]): string {
  return table(
    ['Contrôle', 'Statut', 'Détail'],
    checks.map((c) => [c.label || c.id, label(STATUS_LABELS, c.status), c.detail]),
  );
}

function identicalText(v: unknown): string {
  if (v === true) return 'oui (contenu prouvé identique)';
  if (v === false) return 'non (différences trouvées)';
  return 'inconnu (le contenu n’a PAS été vérifié)';
}

function compareMd(r: Partial<CompareReport>, level = 2): string {
  const h = '#'.repeat(level);
  const cols = arr<CompareCollectionResult>(r.collections);
  const lines: string[] = [];
  lines.push(`- Niveau\u00a0: ${md(label(LEVEL_LABELS, r.level))}`);
  lines.push(`- Identiques\u00a0: **${identicalText(r.identical)}**`);
  if (r.summary) lines.push(`- Résumé\u00a0: ${md(r.summary)}`);
  const a = asObject(r.a);
  const b = asObject(r.b);
  if (a.db) lines.push(`- A\u00a0: ${code(String(a.db))} (connexion ${code(String(a.connectionId ?? ''))})`);
  if (b.db) lines.push(`- B\u00a0: ${code(String(b.db))} (connexion ${code(String(b.connectionId ?? ''))})`);
  for (const n of arr<string>(r.notes)) lines.push(`- Remarque\u00a0: ${md(n)}`);
  lines.push('');
  lines.push(`${h} Collections`, '');
  lines.push(
    table(
      ['Collection', 'Présence', 'Documents A', 'Documents B', 'Options identiques', 'Validateur identique', 'Écarts d’index', 'Empreinte', 'Contenu', 'Absents de A', 'Absents de B', 'Différents'],
      cols.map((c) => {
        const d = c.indexDiff ?? { onlyA: [], onlyB: [], different: [] };
        const idx = [
          d.onlyA.length ? `A seulement\u00a0: ${d.onlyA.join(', ')}` : '',
          d.onlyB.length ? `B seulement\u00a0: ${d.onlyB.join(', ')}` : '',
          d.different.length ? `différents\u00a0: ${d.different.join(', ')}` : '',
        ].filter(Boolean).join('\u00a0; ');
        const content =
          c.contentEqual === true
            ? `identique (${String(label(CONTENT_CHECK_LABELS, c.contentCheck))})`
            : c.contentEqual === false
              ? 'différent'
              : 'non vérifié';
        return [
          c.name,
          label(PRESENCE_LABELS, c.presence),
          c.countA,
          c.countB,
          yesNo(c.optionsEqual),
          yesNo(c.validatorEqual),
          idx || 'aucun',
          label(HASH_LABELS, c.hash),
          content,
          c.missingInA,
          c.missingInB,
          c.different,
        ];
      }),
    ),
  );
  const notes = cols.flatMap((c) => arr<string>(c.notes).map((n) => [c.name, n]));
  if (notes.length > 0) {
    lines.push(`${h} Remarques`, '', table(['Collection', 'Remarque'], notes));
  }
  const samples = cols.flatMap((c) =>
    arr<CompareCollectionResult['samples'][number]>(c.samples).map((s) => [
      c.name,
      label(SAMPLE_KIND_LABELS, s.kind),
      code(s._idEJSON),
      (s.fieldPaths ?? []).map(code).join(', '),
    ]),
  );
  lines.push(`${h} Exemples (_id et chemins de champs uniquement, jamais de valeurs)`, '');
  lines.push(samples.length === 0 ? '_Aucun._\n' : `| Collection | Nature | _id | Chemins de champs |\n| --- | --- | --- | --- |\n${samples.map((s) => `| ${md(s[0])} | ${md(s[1])} | ${String(s[2]).replace(/\|/g, '\\|')} | ${String(s[3] || '—').replace(/\|/g, '\\|')} |`).join('\n')}\n`);
  if (cols.some((c) => c.samplesTruncated)) lines.push('_Certains exemples ont été omis (limite atteinte)\u00a0; les compteurs restent exhaustifs._\n');
  return lines.join('\n');
}

function toMarkdown(view: ReportView): string {
  const r = asObject(view.report);
  if (view.kind === 'compare') {
    return [...headerLines(view, 'Rapport de comparaison'), compareMd(r as Partial<CompareReport>)].join('\n');
  }
  if (view.kind === 'dryrun') {
    const d = r as Partial<DryRunReport>;
    return [
      ...headerLines(view, 'Rapport de simulation'),
      `- Bloquant\u00a0: **${yesNo(d.blocking)}**`,
      `- Version de la source\u00a0: ${md(d.sourceVersion)}`,
      `- Version de la destination\u00a0: ${md(d.destVersion)}`,
      `- Version des outils MongoDB\u00a0: ${md(d.toolsVersion)}`,
      `- Octets estimés\u00a0: ${md(d.estimatedBytes)}`,
      `- Octets libres sur le disque\u00a0: ${typeof d.freeDiskBytes === 'number' && d.freeDiskBytes < 0 ? 'inconnu' : md(d.freeDiskBytes)}`,
      '',
      '## Contrôles',
      '',
      checksMd(arr<CheckResult>(d.checks)),
      '## Collections',
      '',
      table(
        ['Source', 'Cible', 'Documents', 'Taille des données (octets)', 'Index', 'Type'],
        arr<DryRunReport['collections'][number]>(d.collections).map((c) => [c.source, c.target, c.count, c.dataSize, c.indexes, label(TYPE_LABELS, c.type)]),
      ),
    ].join('\n');
  }
  const v = r as Partial<VerificationReport>;
  const parts = [
    ...headerLines(view, 'Rapport de vérification'),
    `- Vérification\u00a0: **${md(label(RESULT_LABELS, v.result))}**`,
    `- Source inchangée\u00a0: ${md(label(SOURCE_UNCHANGED_LABELS, v.sourceUnchanged))}`,
    '',
    '## Contrôles',
    '',
    checksMd(arr<CheckResult>(v.checks)),
  ];
  if (v.deep) parts.push('## Comparaison du contenu', '', compareMd(v.deep, 3));
  return parts.join('\n');
}

/* ------------------------------------------------------------------ */
/* CSV                                                                 */
/* ------------------------------------------------------------------ */

const COMPARE_HEADERS = [
  'ligne',
  'collection',
  'présence',
  'documents_a',
  'documents_b',
  'options_identiques',
  'validateur_identique',
  'index_a_seulement',
  'index_b_seulement',
  'index_différents',
  'empreinte',
  'contrôle_du_contenu',
  'contenu_identique',
  'absents_de_a',
  'absents_de_b',
  'différents',
  'nature_exemple',
  'exemple_id_ejson',
  'exemple_chemins_de_champs',
];

const ROW_LABELS = {
  summary: 'résumé',
  check: 'contrôle',
  collection: 'collection',
  sample: 'exemple',
} as const;

function compareRows(r: Partial<CompareReport>): unknown[][] {
  const rows: unknown[][] = [];
  for (const c of arr<CompareCollectionResult>(r.collections)) {
    const d = c.indexDiff ?? { onlyA: [], onlyB: [], different: [] };
    rows.push([
      ROW_LABELS.collection,
      c.name,
      label(PRESENCE_LABELS, c.presence),
      c.countA,
      c.countB,
      bool(c.optionsEqual),
      bool(c.validatorEqual),
      csvList(d.onlyA),
      csvList(d.onlyB),
      csvList(d.different),
      label(HASH_LABELS, c.hash),
      label(CONTENT_CHECK_LABELS, c.contentCheck),
      bool(c.contentEqual),
      c.missingInA,
      c.missingInB,
      c.different,
      '',
      '',
      '',
    ]);
    for (const s of arr<CompareCollectionResult['samples'][number]>(c.samples)) {
      rows.push([ROW_LABELS.sample, c.name, '', '', '', '', '', '', '', '', '', '', '', '', '', '', label(SAMPLE_KIND_LABELS, s.kind), s._idEJSON, csvList(s.fieldPaths)]);
    }
  }
  return rows;
}

function toCsv(view: ReportView): string {
  const r = asObject(view.report);
  if (view.kind === 'compare') {
    const c = r as Partial<CompareReport>;
    const summary = [ROW_LABELS.summary, '', '', '', '', '', '', '', '', '', '', label(LEVEL_LABELS, c.level), bool(c.identical), '', '', '', '', '', ''];
    return csv(COMPARE_HEADERS, [summary, ...compareRows(c)]);
  }
  if (view.kind === 'dryrun') {
    const d = r as Partial<DryRunReport>;
    const headers = ['ligne', 'id', 'libellé', 'statut', 'détail', 'source', 'cible', 'documents', 'taille_des_données', 'index', 'type'];
    const rows: unknown[][] = [
      [ROW_LABELS.summary, view.id, 'bloquant', bool(d.blocking), '', '', '', '', d.estimatedBytes, '', ''],
      ...arr<CheckResult>(d.checks).map((c) => [ROW_LABELS.check, c.id, c.label, label(STATUS_LABELS, c.status), c.detail, '', '', '', '', '', '']),
      ...arr<DryRunReport['collections'][number]>(d.collections).map((c) => [
        ROW_LABELS.collection,
        '',
        '',
        '',
        '',
        c.source,
        c.target,
        c.count,
        c.dataSize,
        c.indexes,
        label(TYPE_LABELS, c.type),
      ]),
    ];
    return csv(headers, rows);
  }
  const v = r as Partial<VerificationReport>;
  const headers = ['ligne', 'id', 'libellé', 'statut', 'détail', ...COMPARE_HEADERS.slice(1)];
  const pad = COMPARE_HEADERS.length - 1;
  const rows: unknown[][] = [
    [
      ROW_LABELS.summary,
      view.id,
      'vérification',
      label(RESULT_LABELS, v.result),
      `source inchangée\u00a0: ${String(label(SOURCE_UNCHANGED_LABELS, v.sourceUnchanged ?? 'unknown'))}`,
      ...Array(pad).fill(''),
    ],
    ...arr<CheckResult>(v.checks).map((c) => [ROW_LABELS.check, c.id, c.label, label(STATUS_LABELS, c.status), c.detail, ...Array(pad).fill('')]),
    ...(v.deep ? compareRows(v.deep).map((row) => [row[0], '', '', '', '', ...row.slice(1)]) : []),
  ];
  return csv(headers, rows);
}
