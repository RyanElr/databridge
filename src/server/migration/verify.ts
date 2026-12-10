import { compareFingerprints, type DatabaseFingerprint, type FingerprintDiff } from '../engines/mongodb/fingerprint';
import type { WatchSummary } from '../engines/mongodb/sourceWatcher';
import { agree, compareLevelLabel, listNames, plural, q } from '../text/fr';
import type {
  CheckResult,
  CompareLevel,
  CompareReport,
  CompareRequest,
  OperationContext,
  VerificationReport,
} from '../types';

/**
 * Vérification d'une migration (cf. ARCHITECTURE F étape 5 et G).
 *
 * 1. Rapide (toujours, implémentée ici) : à partir des empreintes (`fingerprint.ts`) de la
 *    source (S1) et de la destination : liste des collections, type, options normalisées
 *    (sans `uuid`), validateurs, index normalisés (sans `v` ni `ns`), `countDocuments` exacts.
 *    Des comptes égaux NE PROUVENT PAS que le contenu est identique : le détail le dit.
 * 2. `hash` / `deep` : délégués à un `DeepVerifier` branché sur le moteur de comparaison
 *    (`resolveDeepVerifier`). Sans vérificateur (injection de test), ces contrôles sont
 *    `skipped` — jamais `pass` par défaut.
 * 3. Source inchangée : S0 comparée à S1 et aux événements du flux de modifications. Toute
 *    écriture détectée sur la source fait ÉCHOUER la vérification (`source.unchanged` en
 *    `fail`) : la copie reflète la source à l'instant de la sauvegarde, pas son état actuel.
 *    Par défaut, S0 / S1 n'utilisent PAS `dbHash` (verrou sur la base source) : une mise à
 *    jour qui ne change pas les comptes n'est alors détectée que par le flux de modifications,
 *    et le rapport le dit.
 */

/** Vérification de contenu (niveaux `hash` et `deep`), même signature que `CompareProvider.compare`. */
export interface DeepVerifier {
  compare(r: CompareRequest, ctx: OperationContext): Promise<CompareReport>;
}

/**
 * Point de branchement UNIQUE de la vérification de contenu (hash / deep) : délégation au
 * moteur de comparaison (`src/server/compare/verifier.ts` → `runComparison`, lecture seule).
 * Import dynamique : évite le cycle migration → comparaison → registre des moteurs → migration.
 * Le type de retour reste `DeepVerifier | null` : les tests peuvent injecter `null` (contrôles
 * `skipped`, jamais `pass`) ou un faux vérificateur par `ExecutorDeps.deepVerifier`.
 */
export function resolveDeepVerifier(): DeepVerifier | null {
  return {
    async compare(r, ctx) {
      const { verifyContent } = await import('../compare/verifier');
      return verifyContent(r, ctx);
    },
  };
}

export const VERIFY_CHECK_IDS = [
  'verify.collections',
  'verify.options',
  'verify.validators',
  'verify.indexes',
  'verify.counts',
  'verify.hash',
  'verify.deep',
  'source.unchanged',
] as const;

function names(list: readonly string[], max = 8): string {
  return listNames(list, max);
}

/**
 * Comparaison rapide source (S1) / destination. `expected` : collections migrées.
 * `sourceAtStart` (S0) sert uniquement à expliquer un écart de comptes.
 */
export function quickVerificationChecks(input: {
  source: DatabaseFingerprint;
  destination: DatabaseFingerprint;
  expected: readonly string[];
  sourceAtStart?: DatabaseFingerprint | null;
}): CheckResult[] {
  const { source, destination } = input;
  const dstLabel = q(destination.db);
  const expected = [...input.expected].sort();
  const src = new Map(source.collections.map((c) => [c.name, c]));
  const dst = new Map(destination.collections.map((c) => [c.name, c]));
  const s0 = new Map((input.sourceAtStart?.collections ?? []).map((c) => [c.name, c]));
  const checks: CheckResult[] = [];

  const missingInDest = expected.filter((n) => !dst.has(n));
  const missingInSource = expected.filter((n) => !src.has(n));
  const unexpected = [...dst.keys()].filter((n) => !expected.includes(n));
  const both = expected.filter((n) => src.has(n) && dst.has(n));
  if (missingInDest.length || missingInSource.length || unexpected.length) {
    const parts: string[] = [];
    if (missingInDest.length) parts.push(`absentes de la destination : ${names(missingInDest)}`);
    if (missingInSource.length) parts.push(`plus présentes dans la source : ${names(missingInSource)}`);
    if (unexpected.length) parts.push(`inattendues dans la destination : ${names(unexpected)}`);
    checks.push({ id: 'verify.collections', label: 'Collections', status: 'fail', detail: `Les listes de collections de la base ${dstLabel} diffèrent de la source (${parts.join(' ; ')}).` });
  } else {
    checks.push({
      id: 'verify.collections',
      label: 'Collections',
      status: 'pass',
      detail: `${expected.length < 2 ? `${plural(expected.length, 'collection ou vue présente', 'collections ou vues présentes')}` : `Les ${expected.length} collections et vues sont présentes`} dans la base de destination ${dstLabel}.`,
    });
  }

  const optionDiffs = both.filter((n) => src.get(n)?.options !== dst.get(n)?.options || src.get(n)?.type !== dst.get(n)?.type);
  checks.push({
    id: 'verify.options',
    label: 'Options des collections',
    status: optionDiffs.length ? 'fail' : 'pass',
    detail: optionDiffs.length
      ? `Options ou type différents dans la base ${dstLabel} pour : ${names(optionDiffs)}.`
      : `Les types et options des collections (collection plafonnée, collation, séries temporelles, définitions de vues…) de la base ${dstLabel} correspondent.`,
  });

  const validatorDiffs = both.filter((n) => src.get(n)?.validator !== dst.get(n)?.validator);
  const withValidator = both.filter((n) => src.get(n)?.validator !== null).length;
  checks.push({
    id: 'verify.validators',
    label: 'Validateurs',
    status: validatorDiffs.length ? 'fail' : 'pass',
    detail: validatorDiffs.length
      ? `Validateurs différents dans la base ${dstLabel} pour : ${names(validatorDiffs)}.`
      : `Les validateurs de la base ${dstLabel} correspondent (${plural(withValidator, 'collection avec validateur', 'collections avec validateur')}).`,
  });

  const indexDiffs: string[] = [];
  let indexCount = 0;
  for (const n of both) {
    const a = new Map((src.get(n)?.indexes ?? []).map((i) => [i.name, i.spec]));
    const b = new Map((dst.get(n)?.indexes ?? []).map((i) => [i.name, i.spec]));
    indexCount += a.size;
    const onlyA = [...a.keys()].filter((k) => !b.has(k));
    const onlyB = [...b.keys()].filter((k) => !a.has(k));
    const different = [...a.keys()].filter((k) => b.has(k) && a.get(k) !== b.get(k));
    if (onlyA.length || onlyB.length || different.length) {
      const parts: string[] = [];
      if (onlyA.length) parts.push(`${agree(onlyA.length, 'absent', 'absents')} : ${onlyA.join(', ')}`);
      if (onlyB.length) parts.push(`${agree(onlyB.length, 'en trop', 'en trop')} : ${onlyB.join(', ')}`);
      if (different.length) parts.push(`${agree(different.length, 'différent', 'différents')} : ${different.join(', ')}`);
      indexDiffs.push(`${q(n)} (${parts.join(' ; ')})`);
    }
  }
  checks.push({
    id: 'verify.indexes',
    label: 'Index',
    status: indexDiffs.length ? 'fail' : 'pass',
    detail: indexDiffs.length
      ? `Index différents dans la base ${dstLabel} : ${indexDiffs.slice(0, 8).join(' | ')}.`
      : `${plural(indexCount, 'index correspond', 'index correspondent')} dans la base ${dstLabel}.`,
  });

  const countDiffs: string[] = [];
  let docs = 0;
  let counted = 0;
  for (const n of both) {
    const a = src.get(n);
    const b = dst.get(n);
    if (!a || !b || a.type === 'view') continue;
    counted++;
    docs += a.count ?? 0;
    if (a.count !== b.count) {
      const start = s0.get(n)?.count;
      const note = start !== undefined && start === b.count ? ', identique à la source au début de la migration' : '';
      countDiffs.push(`${q(n)} : source ${a.count ?? 'inconnu'}, destination ${b.count ?? 'inconnu'}${note}`);
    }
  }
  checks.push({
    id: 'verify.counts',
    label: 'Nombres de documents (exacts)',
    status: countDiffs.length ? 'fail' : 'pass',
    detail: countDiffs.length
      ? `Nombres de documents différents dans la base ${dstLabel} : ${countDiffs.slice(0, 8).join(' ; ')}.`
      : `Les nombres exacts de documents de la base ${dstLabel} correspondent pour ${plural(counted, 'collection', 'collections')} (${plural(docs, 'document', 'documents')}). Des nombres égaux ne prouvent pas un contenu identique.`,
  });
  return checks;
}

/** Contrôles `verify.hash` et `verify.deep` (délégués, ou `skipped`). */
export async function contentVerificationChecks(
  level: CompareLevel,
  verifier: DeepVerifier | null,
  request: CompareRequest,
  ctx: OperationContext,
): Promise<{ checks: CheckResult[]; report?: CompareReport }> {
  const label = { hash: 'Empreinte du contenu (dbHash sur la source et la destination)', deep: 'Comparaison document par document' } as const;
  const levelName = compareLevelLabel;
  const dstLabel = q(request.b.db);
  const notRequested = (l: 'hash' | 'deep'): CheckResult => ({
    id: `verify.${l}`,
    label: label[l],
    status: 'skipped',
    detail:
      l === 'hash' && level === 'deep'
        ? 'Couvert par la comparaison document par document.'
        : `Non demandé (niveau de vérification « ${levelName(level)} »).`,
  });
  if (level === 'quick') return { checks: [notRequested('hash'), notRequested('deep')] };
  const other: 'hash' | 'deep' = level === 'hash' ? 'deep' : 'hash';
  if (!verifier) {
    return {
      checks: sortById([
        {
          id: `verify.${level}`,
          label: label[level],
          status: 'skipped',
          detail: `La vérification du contenu (« ${levelName(level)} ») n’est pas disponible dans cette version : seuls les métadonnées et les nombres exacts de documents de la base ${dstLabel} ont été comparés. Le contenu n’a PAS été vérifié.`,
        },
        notRequested(other),
      ]),
    };
  }
  let report: CompareReport;
  try {
    report = await verifier.compare({ ...request, level }, ctx);
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    return {
      checks: sortById([
        {
          id: `verify.${level}`,
          label: label[level],
          status: 'warn',
          detail: `La vérification du contenu (« ${levelName(level)} ») de la base ${dstLabel} n’a pas pu aboutir. Le contenu n’a PAS été vérifié.`,
        },
        notRequested(other),
      ]),
    };
  }
  const differing = report.collections.filter(
    (c) => c.presence !== 'both' || (c.different ?? 0) > 0 || (c.missingInA ?? 0) > 0 || (c.missingInB ?? 0) > 0 || c.hash === 'different',
  );
  const byHash = report.collections.filter((c) => c.contentCheck === 'hash').length;
  const byDeep = report.collections.filter((c) => c.contentCheck === 'deep').length;
  const how =
    level === 'hash'
      ? ` Prouvé par dbHash des deux côtés pour ${plural(byHash, 'collection', 'collections')}${byDeep ? ` et document par document pour ${byDeep}` : ''}.`
      : ` Prouvé document par document (lecture par curseur, sans dbHash) pour ${plural(byDeep, 'collection', 'collections')}.`;
  const main: CheckResult =
    report.identical === true
      ? {
          id: `verify.${level}`,
          label: label[level],
          status: 'pass',
          detail: `Le contenu de la base de destination ${dstLabel} est identique à la source.${how}`,
        }
      : report.identical === false
        ? {
            id: `verify.${level}`,
            label: label[level],
            status: 'fail',
            detail: `Contenu différent dans la base ${dstLabel} pour : ${names(differing.map((c) => c.name))}.`,
          }
        : {
            id: `verify.${level}`,
            label: label[level],
            status: 'warn',
            detail: `Le contenu de la base ${dstLabel} n’a pas pu être entièrement comparé (par exemple dbHash indisponible).`,
          };
  return { checks: sortById([main, notRequested(other)]), report };
}

function sortById(list: CheckResult[]): CheckResult[] {
  return [...list].sort((a, b) => a.id.localeCompare(b.id));
}

export type SourceVerdict = VerificationReport['sourceUnchanged'];

/**
 * Conclusion « source inchangée » :
 * - `changed` : S0 ≠ S1, ou au moins un événement pertinent du flux de modifications ;
 * - `yes` : S0 = S1 ET surveillance complète sans événement ;
 * - `unknown` : S1 non mesurée, ou surveillance indisponible / interrompue.
 */
export function sourceVerdict(input: {
  diff: FingerprintDiff | null;
  watch: WatchSummary | null;
  relevantEvents: number;
  /** Nom de la base source (cité dans les messages). */
  sourceDb?: string;
}): { verdict: SourceVerdict; check: CheckResult } {
  const { diff, watch, relevantEvents } = input;
  const srcLabel = input.sourceDb ? `la base source ${q(input.sourceDb)}` : 'la base source';
  const base = { id: 'source.unchanged', label: 'Source inchangée pendant la migration' };
  const watchStatus = (s: string) => (s === 'failed' ? 'interrompu' : s === 'unavailable' ? 'indisponible' : s === 'watching' ? 'actif' : s);
  const watchText =
    watch === null
      ? 'Flux de modifications (change stream) non démarré.'
      : watch.status === 'stopped'
        ? `Flux de modifications (change stream) actif pendant toute la migration : ${plural(relevantEvents, 'écriture pertinente', 'écritures pertinentes')}.`
        : `Flux de modifications (change stream) ${watchStatus(watch.status)} : ${(watch.reason ?? 'sans détail').replace(/\.$/, '')}.`;
  if ((diff && !diff.equal) || relevantEvents > 0) {
    const what = diff && !diff.equal ? ` Différences : ${diff.differences.slice(0, 6).join(' ')}` : '';
    return {
      verdict: 'changed',
      check: {
        ...base,
        // Échec : une copie d'une source modifiée pendant le transfert n'est jamais « réussie ».
        status: 'fail',
        detail: `Des écritures ont été détectées sur ${srcLabel} pendant la migration (par un autre client : DataBridge n’écrit jamais dans la source).${what} ${watchText} La copie reflète la source au moment de la sauvegarde (mongodump), pas son état actuel. Relancer la migration pendant une fenêtre de maintenance, sans écriture sur la source.`,
      },
    };
  }
  if (!diff) {
    return { verdict: 'unknown', check: { ...base, status: 'skipped', detail: `L’empreinte de ${srcLabel} n’a pas pu être comparée. ${watchText}` } };
  }
  const content = diff.contentCompared
    ? 'métadonnées, index, nombres exacts de documents et dbHash de la source'
    : diff.contentHashRequested
      ? 'métadonnées, index et nombres exacts de documents ; dbHash demandé mais indisponible'
      : 'métadonnées, index et nombres exacts de documents ; dbHash non exécuté sur la source (désactivé par défaut)';
  if (watch?.status === 'stopped') {
    return {
      verdict: 'yes',
      check: { ...base, status: 'pass', detail: `Les empreintes de ${srcLabel} avant et après sont identiques (${content}). ${watchText}` },
    };
  }
  const blind = diff.contentCompared
    ? ''
    : ' Sans surveillance continue ni empreinte du contenu, une modification qui ne change pas les nombres de documents ne peut pas être détectée.';
  return {
    verdict: 'unknown',
    check: {
      ...base,
      status: 'warn',
      detail: `Les empreintes de ${srcLabel} avant et après sont identiques (${content}), mais les écritures n’ont pas pu être surveillées en continu. ${watchText}${blind}`,
    },
  };
}

/** Contrôle `source.unchanged` quand l'opération s'est arrêtée avant l'empreinte S0 et la surveillance. */
export function sourceNotMonitoredCheck(): { verdict: SourceVerdict; check: CheckResult } {
  return {
    verdict: 'unknown',
    check: {
      id: 'source.unchanged',
      label: 'Source inchangée pendant la migration',
      status: 'skipped',
      detail: 'Non démarré : la migration s’est arrêtée avant l’empreinte de la source et le début de la surveillance des écritures.',
    },
  };
}

/** Résultat global : `failed` dès qu'un contrôle échoue, sinon `passed`. */
export function overallResult(checks: readonly CheckResult[]): 'passed' | 'failed' {
  return checks.some((c) => c.status === 'fail') ? 'failed' : 'passed';
}

export { compareFingerprints };
