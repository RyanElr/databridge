import { collectionTypeLabel, plural, q } from '../text/fr';
import { randomUUID } from 'node:crypto';
import type { MongoClient, ReadPreferenceMode } from 'mongodb';
import type { CompareCollectionResult, CompareLevel, CompareReport, DbRef } from '../types';
import { collectionHashes, hashVerdict } from './dbHash';
import { CompareAbortedError, deepCompareCollection } from './deep';
import {
  EMPTY_INDEX_DIFF,
  hasQuickDifference,
  listCollectionMetas,
  onlyOneSideResult,
  quickCollectionResult,
  snapshotCollection,
  type CollectionSnapshot,
} from './quick';

/**
 * Orchestration d'une comparaison complète entre deux bases (rapide, puis hash et/ou
 * approfondie selon le niveau). LECTURE SEULE de bout en bout.
 *
 * Règle d'`identical` (non négociable) :
 * - `false` dès qu'une différence est PROUVÉE (collection absente, compte, index, options,
 *   validateur, hash différent confirmé par l'approfondi, document manquant ou différent) ;
 * - `true` UNIQUEMENT si chaque collection a été prouvée identique (hash égal ou
 *   comparaison approfondie sans écart) et qu'aucune métadonnée ne diffère ;
 * - `null` sinon (ex. niveau rapide sans écart) : « metadata match, content NOT verified ».
 */

export interface CompareSideInput {
  client: MongoClient;
  db: string;
  /** Sélection éventuelle ; absente : toutes les collections de ce côté. */
  collections?: readonly string[];
}

export type ComparePhase = 'metadata' | 'hash' | 'deep';

export interface CompareProgressEvent {
  phase: ComparePhase;
  /** Collection concernée (absente pour un événement de phase). */
  collection?: string;
  /** Fraction réelle (0..1) de la phase, `null` si inconnue. */
  phaseFraction: number | null;
  /**
   * Documents comparés pour la collection en cours (phase deep) : le plus avancé des deux
   * curseurs (jamais la somme A + B, qui doublerait le nombre de documents).
   */
  docsDone?: number;
  /** Documents à comparer : le plus grand des deux comptes exacts. */
  docsTotal?: number | null;
  collectionStatus?: 'pending' | 'running' | 'done' | 'failed';
}

export interface CompareHooks {
  signal?: AbortSignal;
  onPhase?: (phase: ComparePhase, index: number, total: number) => void;
  onProgress?: (e: CompareProgressEvent) => void;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export interface RunComparisonInput {
  a: CompareSideInput;
  b: CompareSideInput;
  level: CompareLevel;
  fieldPaths: boolean;
  sampleLimit: number;
  readPreference?: ReadPreferenceMode;
  batchSize?: number;
  /** Méta-informations recopiées dans le rapport. */
  reportId?: string;
  opId?: string;
  refs?: { a: DbRef; b: DbRef };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CompareAbortedError();
}

function selection(all: CollectionSnapshot['name'][], wanted: readonly string[] | undefined): Set<string> {
  return new Set(wanted ? wanted : all);
}

/** Collections dont le contenu peut être lu par un curseur trié sur `_id`. */
function contentComparable(r: CompareCollectionResult): boolean {
  return r.presence === 'both' && r.type === 'collection';
}

export async function runComparison(input: RunComparisonInput, hooks: CompareHooks = {}): Promise<CompareReport> {
  const { signal } = hooks;
  const log = hooks.log ?? (() => {});
  const phases: ComparePhase[] = ['metadata'];
  if (input.level === 'hash') phases.push('hash', 'deep');
  if (input.level === 'deep') phases.push('deep');
  const phaseIndex = (p: ComparePhase) => phases.indexOf(p);

  /* ---------------- 1. Métadonnées et comptes ---------------- */
  hooks.onPhase?.('metadata', 0, phases.length);
  throwIfAborted(signal);
  const [metasA, metasB] = await Promise.all([
    listCollectionMetas(input.a.client, input.a.db),
    listCollectionMetas(input.b.client, input.b.db),
  ]);
  // Sélection : A selon a.collections ; B selon b.collections, sinon la même sélection que A.
  const selA = selection(metasA.map((m) => m.name), input.a.collections);
  const selB = selection(metasB.map((m) => m.name), input.b.collections ?? input.a.collections);
  const byNameA = new Map(metasA.filter((m) => selA.has(m.name)).map((m) => [m.name, m]));
  const byNameB = new Map(metasB.filter((m) => selB.has(m.name)).map((m) => [m.name, m]));
  const notes: string[] = [];
  for (const name of selA) if (!metasA.some((m) => m.name === name)) notes.push(`La collection sélectionnée ${q(name)} n’existe pas dans A (base ${q(input.a.db)}).`);
  for (const name of input.b.collections ?? []) {
    if (!metasB.some((m) => m.name === name)) notes.push(`La collection sélectionnée ${q(name)} n’existe pas dans B (base ${q(input.b.db)}).`);
  }
  const names = [...new Set([...byNameA.keys(), ...byNameB.keys()])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));

  const results: CompareCollectionResult[] = [];
  for (let i = 0; i < names.length; i++) {
    throwIfAborted(signal);
    const name = names[i] as string;
    hooks.onProgress?.({ phase: 'metadata', collection: name, phaseFraction: i / Math.max(1, names.length), collectionStatus: 'running' });
    const ma = byNameA.get(name);
    const mb = byNameB.get(name);
    const [sa, sb] = await Promise.all([
      ma ? snapshotCollection(input.a.client, input.a.db, ma) : Promise.resolve(null),
      mb ? snapshotCollection(input.b.client, input.b.db, mb) : Promise.resolve(null),
    ]);
    let r: CompareCollectionResult;
    if (sa && sb) r = quickCollectionResult(sa, sb);
    else if (sa) r = onlyOneSideResult(sa, 'A');
    else r = onlyOneSideResult(sb as CollectionSnapshot, 'B');
    if (sa && sb && sa.type !== sb.type) (r.notes ??= []).push(`Type de la collection ${q(name)} différent : ${collectionTypeLabel(sa.type)} dans A, ${collectionTypeLabel(sb.type)} dans B.`);
    r.contentCheck = 'none';
    r.contentEqual = r.presence === 'both' ? null : false;
    if (r.presence === 'both' && r.countA !== undefined && r.countB !== undefined && r.countA !== r.countB) r.contentEqual = false;
    results.push(r);
  }
  hooks.onProgress?.({ phase: 'metadata', phaseFraction: 1 });
  log('info', `Métadonnées comparées pour ${plural(names.length, 'collection', 'collections')} (A : ${q(input.a.db)}, B : ${q(input.b.db)}).`);

  /* ---------------- 2. Hash (dbHash) ---------------- */
  const needDeep = new Set<string>();
  if (input.level === 'hash') {
    hooks.onPhase?.('hash', phaseIndex('hash'), phases.length);
    throwIfAborted(signal);
    const candidates = results.filter(contentComparable).map((r) => r.name);
    const [ha, hb] = await Promise.all([
      collectionHashes(input.a.client, input.a.db, candidates),
      collectionHashes(input.b.client, input.b.db, candidates),
    ]);
    for (const r of results) {
      if (!contentComparable(r)) continue;
      r.hash = hashVerdict(ha.get(r.name), hb.get(r.name));
      if (r.hash === 'equal') {
        r.contentCheck = 'hash';
        r.contentEqual = true;
      } else {
        needDeep.add(r.name);
      }
    }
    const unavailable = results.filter((r) => r.hash === 'unavailable').length;
    if (unavailable > 0) log('warn', `dbHash indisponible pour ${plural(unavailable, 'collection', 'collections')} : comparaison document par document à la place.`);
    hooks.onProgress?.({ phase: 'hash', phaseFraction: 1 });
  } else if (input.level === 'deep') {
    for (const r of results) if (contentComparable(r)) needDeep.add(r.name);
  }

  /* ---------------- 3. Approfondi ---------------- */
  if (input.level !== 'quick') {
    hooks.onPhase?.('deep', phaseIndex('deep'), phases.length);
    const targets = results.filter((r) => needDeep.has(r.name));
    // Unité de progression : documents d'UN côté (le plus grand), pas la somme des deux bases.
    const sideTotal = (r: CompareCollectionResult) => Math.max(r.countA ?? 0, r.countB ?? 0);
    const docsTotalAll = targets.reduce((s, r) => s + sideTotal(r), 0);
    let docsBefore = 0;
    for (const r of targets) {
      throwIfAborted(signal);
      const total = sideTotal(r);
      hooks.onProgress?.({
        phase: 'deep',
        collection: r.name,
        phaseFraction: docsTotalAll > 0 ? docsBefore / docsTotalAll : null,
        docsDone: 0,
        docsTotal: total,
        collectionStatus: 'running',
      });
      const deep = await deepCompareCollection(
        { client: input.a.client, db: input.a.db },
        { client: input.b.client, db: input.b.db },
        r.name,
        {
          fieldPaths: input.fieldPaths,
          sampleLimit: input.sampleLimit,
          batchSize: input.batchSize,
          readPreference: input.readPreference,
          signal,
          onProgress: (p) => {
            const done = Math.min(total, Math.max(p.readA, p.readB));
            hooks.onProgress?.({
              phase: 'deep',
              collection: r.name,
              phaseFraction: docsTotalAll > 0 ? Math.min(1, (docsBefore + done) / docsTotalAll) : null,
              docsDone: done,
              docsTotal: total,
              collectionStatus: 'running',
            });
          },
        },
      );
      docsBefore += total;
      r.missingInA = deep.missingInA;
      r.missingInB = deep.missingInB;
      r.different = deep.different;
      r.samples = deep.samples;
      if (deep.samplesTruncated) r.samplesTruncated = true;
      r.contentCheck = 'deep';
      r.contentEqual = deep.identical;
      if (r.hash === 'different' && deep.identical) {
        (r.notes ??= []).push(`dbHash différait pour ${q(r.name)}, mais la comparaison document par document n’a trouvé aucune différence.`);
      }
      hooks.onProgress?.({
        phase: 'deep',
        collection: r.name,
        phaseFraction: docsTotalAll > 0 ? Math.min(1, docsBefore / docsTotalAll) : null,
        docsDone: Math.max(deep.readA, deep.readB),
        docsTotal: total,
        collectionStatus: 'done',
      });
      log(
        deep.identical ? 'info' : 'warn',
        `Collection ${q(r.name)} : ${plural(deep.readA, 'document', 'documents')} dans A, ${deep.readB} dans B, ${plural(deep.missingInB, 'absent', 'absents')} de B, ${plural(deep.missingInA, 'absent', 'absents')} de A, ${plural(deep.different, 'différent', 'différents')}.`,
      );
    }
    for (const r of results) {
      if (r.presence === 'both' && r.type === 'timeseries') {
        (r.notes ??= []).push(`La collection de séries temporelles ${q(r.name)} ne peut pas être lue dans l’ordre des _id : le contenu n’a PAS été vérifié.`);
      }
      if (r.presence === 'both' && r.type === 'view') {
        (r.notes ??= []).push(`La vue ${q(r.name)} ne contient pas de documents : seule sa définition (viewOn, pipeline) est comparée.`);
      }
    }
  }
  throwIfAborted(signal);
  // Collections terminées sans lecture approfondie (vues, hash égal, niveau rapide, présentes
  // d'un seul côté) : annoncées terminées, jamais laissées « pending » après un succès.
  const lastPhase = phases[phases.length - 1] as ComparePhase;
  for (const r of results) {
    if (needDeep.has(r.name)) continue;
    hooks.onProgress?.({ phase: lastPhase, collection: r.name, phaseFraction: 1, collectionStatus: 'done' });
  }

  /* ---------------- 4. Conclusion ---------------- */
  for (const r of results) {
    // Une vue est « identique » quand sa définition l'est (elle ne contient aucun document).
    if (r.presence === 'both' && r.type === 'view' && r.optionsEqual === true) {
      r.contentEqual = input.level === 'quick' ? null : true;
    }
  }
  const anyDifference = results.some((r) => hasQuickDifference(r) || r.contentEqual === false);
  const allProven = results.every((r) => r.contentEqual === true);
  // Le niveau rapide ne prouve jamais l'identité du contenu, même pour des sélections vides.
  const identical: boolean | null = anyDifference ? false : allProven && input.level !== 'quick' ? true : null;

  let summary: string;
  if (identical === false) summary = `Différences trouvées entre ${q(input.a.db)} (A) et ${q(input.b.db)} (B).`;
  else if (identical === true) {
    summary =
      results.length === 0
        ? `Les deux sélections sont vides : rien à comparer (identiques).`
        : `Contenu de ${q(input.a.db)} (A) et ${q(input.b.db)} (B) prouvé identique.`;
  } else if (input.level === 'quick') {
    summary = `Les métadonnées et les nombres de documents de ${q(input.a.db)} (A) et ${q(input.b.db)} (B) correspondent. Le contenu n’a PAS été vérifié (comparaison rapide) : identité inconnue.`;
  } else {
    summary = `Aucune différence trouvée entre ${q(input.a.db)} (A) et ${q(input.b.db)} (B), mais le contenu de certaines collections n’a PAS pu être vérifié : identité inconnue.`;
  }

  const report: CompareReport = {
    id: input.reportId ?? randomUUID(),
    level: input.level,
    identical,
    collections: results.map((r) => ({ ...r, indexDiff: r.indexDiff ?? EMPTY_INDEX_DIFF })),
    createdAt: new Date().toISOString(),
    summary,
  };
  if (input.opId) report.opId = input.opId;
  if (input.refs) {
    report.a = input.refs.a;
    report.b = input.refs.b;
  }
  if (notes.length > 0) report.notes = notes;
  return report;
}
