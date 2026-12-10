'use client';

import { Fragment, useState } from 'react';
import { CheckCircle2, ChevronRight, CircleHelp, XCircle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatNumber } from '@/lib/client/format';
import { collectionTypeLabel } from '@/lib/client/operationModel';
import { cn } from '@/lib/utils';
import type { CompareCollectionResult, CompareLevel, CompareReport } from '@/server/types';

export const LEVEL_TEXT: Record<CompareLevel, { title: string; text: string }> = {
  quick: {
    title: 'Rapide',
    text: 'Compare les listes de collections, options, validateurs, index et nombres de documents. Des nombres égaux ne prouvent PAS un contenu identique : le résultat reste « non vérifié » quand tout concorde.',
  },
  hash: {
    title: 'Empreinte (dbHash)',
    text: 'Ajoute dbHash, exécuté sur les deux bases, pour chaque collection (il verrouille chaque base pendant son exécution). Des empreintes égales prouvent un contenu identique. Les collections dont l’empreinte diffère ou est indisponible sont comparées document par document.',
  },
  deep: {
    title: 'Approfondie',
    text: 'Lit chaque document des deux côtés dans l’ordre des _id et compare le BSON brut (types et ordre des champs compris). Nombres exhaustifs de documents manquants et différents, avec des exemples. Le plus lent.',
  },
};

/** Méthode de contrôle du contenu (codes du serveur -> libellés). */
const CONTENT_CHECK_LABEL: Record<string, string> = { hash: 'empreinte', deep: 'approfondie' };

/** Verdict : identique (prouvé), différent (prouvé) ou non vérifié. */
export function IdenticalVerdict({ identical, summary }: { identical: boolean | null; summary?: string }) {
  const meta =
    identical === true
      ? { icon: CheckCircle2, title: 'Identiques', className: 'text-success', border: 'border-success/30 bg-success/5' }
      : identical === false
        ? { icon: XCircle, title: 'Différentes', className: 'text-destructive', border: 'border-destructive/30 bg-destructive/5' }
        : { icon: CircleHelp, title: 'Non vérifié', className: 'text-warning', border: 'border-warning/30 bg-warning/5' };
  const Icon = meta.icon;
  return (
    <div className={cn('flex items-start gap-3 rounded-lg border px-4 py-3', meta.border)} data-testid="compare-verdict" data-identical={String(identical)}>
      <Icon className={cn('mt-0.5 size-5 shrink-0', meta.className)} aria-hidden />
      <div>
        <p className={cn('text-sm font-semibold', meta.className)}>{meta.title}</p>
        <p className="text-sm text-muted-foreground">
          {summary ??
            (identical === null
              ? 'Les métadonnées et les décomptes concordent, mais le contenu n’a pas été vérifié. Utiliser le niveau Empreinte (dbHash) ou Approfondie pour le prouver.'
              : identical
                ? 'Les deux bases sont prouvées identiques à ce niveau.'
                : 'Des différences ont été trouvées.')}
        </p>
      </div>
    </div>
  );
}

function Bool({ value, yes = 'Identique', no = 'Différent' }: { value: boolean | undefined; yes?: string; no?: string }) {
  if (value === undefined) return <span className="text-muted-foreground">—</span>;
  return value ? <span className="text-success">{yes}</span> : <span className="font-medium text-destructive">{no}</span>;
}

function indexStatus(c: CompareCollectionResult): boolean | undefined {
  if (c.presence !== 'both') return undefined;
  const d = c.indexDiff;
  return d.onlyA.length + d.onlyB.length + d.different.length === 0;
}

function ContentCell({ c }: { c: CompareCollectionResult }) {
  if (c.presence !== 'both') return <span className="text-muted-foreground">—</span>;
  const how = c.contentCheck && c.contentCheck !== 'none' ? ` (${CONTENT_CHECK_LABEL[c.contentCheck] ?? c.contentCheck})` : '';
  if (c.contentEqual === true) return <span className="text-success">Identique{how}</span>;
  if (c.contentEqual === false) return <span className="font-medium text-destructive">Différent{how}</span>;
  if (c.hash === 'different') return <span className="font-medium text-destructive">Empreinte différente</span>;
  return <span className="text-warning">Non vérifié</span>;
}

const PRESENCE: Record<CompareCollectionResult['presence'], { label: string; variant: 'secondary' | 'warning' }> = {
  both: { label: 'Les deux', variant: 'secondary' },
  onlyA: { label: 'Seulement dans A', variant: 'warning' },
  onlyB: { label: 'Seulement dans B', variant: 'warning' },
};

const SAMPLE_KIND: Record<string, string> = {
  missingInA: 'Manquant dans A',
  missingInB: 'Manquant dans B',
  different: 'Différent',
};

function hasDetails(c: CompareCollectionResult): boolean {
  const d = c.indexDiff;
  return c.samples.length > 0 || (c.notes?.length ?? 0) > 0 || d.onlyA.length + d.onlyB.length + d.different.length > 0;
}

/** Résultat par collection : présence, comptes, index, validation, options, contenu, échantillons. */
export function CompareCollectionsTable({ collections }: { collections: CompareCollectionResult[] }) {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = (name: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  if (collections.length === 0) return <p className="text-sm text-muted-foreground">Aucune collection n’a été comparée.</p>;

  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="w-8" />
            <TableHead>Collection</TableHead>
            <TableHead>Présence</TableHead>
            <TableHead className="text-right">Nombre A</TableHead>
            <TableHead className="text-right">Nombre B</TableHead>
            <TableHead>Index</TableHead>
            <TableHead>Validation</TableHead>
            <TableHead>Options</TableHead>
            <TableHead>Contenu</TableHead>
            <TableHead className="text-right">Manquants A / B</TableHead>
            <TableHead className="text-right">Différents</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {collections.map((c) => {
            const expandable = hasDetails(c);
            const isOpen = open.has(c.name);
            const countsDiffer = c.countA !== undefined && c.countB !== undefined && c.countA !== c.countB;
            return (
              <Fragment key={c.name}>
                <TableRow data-collection={c.name}>
                  <TableCell className="pr-0">
                    {expandable && (
                      <button
                        type="button"
                        onClick={() => toggle(c.name)}
                        aria-expanded={isOpen}
                        aria-label={`${isOpen ? 'Masquer' : 'Afficher'} le détail de ${c.name}`}
                        className="flex size-6 items-center justify-center rounded text-muted-foreground outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40"
                      >
                        <ChevronRight className={cn('size-4 transition-transform', isOpen && 'rotate-90')} />
                      </button>
                    )}
                  </TableCell>
                  <TableCell className="max-w-[16rem]">
                    <span className="truncate font-mono text-[13px]">{c.name}</span>
                    {c.type && c.type !== 'collection' && (
                      <Badge variant="secondary" className="ml-2">
                        {collectionTypeLabel(c.type)}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge variant={PRESENCE[c.presence].variant}>{PRESENCE[c.presence].label}</Badge>
                  </TableCell>
                  <TableCell className={cn('text-right tabular-nums', countsDiffer && 'font-medium text-destructive')}>{formatNumber(c.countA)}</TableCell>
                  <TableCell className={cn('text-right tabular-nums', countsDiffer && 'font-medium text-destructive')}>{formatNumber(c.countB)}</TableCell>
                  <TableCell>
                    <Bool value={indexStatus(c)} />
                  </TableCell>
                  <TableCell>
                    <Bool value={c.validatorEqual} />
                  </TableCell>
                  <TableCell>
                    <Bool value={c.optionsEqual} />
                  </TableCell>
                  <TableCell>
                    <ContentCell c={c} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {c.missingInA === undefined && c.missingInB === undefined ? '—' : `${formatNumber(c.missingInA ?? 0)} / ${formatNumber(c.missingInB ?? 0)}`}
                  </TableCell>
                  <TableCell className={cn('text-right tabular-nums', (c.different ?? 0) > 0 && 'font-medium text-destructive')}>
                    {formatNumber(c.different)}
                  </TableCell>
                </TableRow>
                {isOpen && (
                  <TableRow className="bg-muted/20 hover:bg-muted/20">
                    <TableCell colSpan={11} className="whitespace-normal">
                      <CollectionDetails c={c} />
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function CollectionDetails({ c }: { c: CompareCollectionResult }) {
  const d = c.indexDiff;
  return (
    <div className="grid gap-4 py-2 lg:grid-cols-2">
      {(d.onlyA.length > 0 || d.onlyB.length > 0 || d.different.length > 0) && (
        <div className="space-y-1 text-sm">
          <p className="font-medium">Différences d’index</p>
          {d.onlyA.length > 0 && (
            <p className="text-muted-foreground">
              Seulement dans A&nbsp;: <span className="font-mono text-foreground">{d.onlyA.join(', ')}</span>
            </p>
          )}
          {d.onlyB.length > 0 && (
            <p className="text-muted-foreground">
              Seulement dans B&nbsp;: <span className="font-mono text-foreground">{d.onlyB.join(', ')}</span>
            </p>
          )}
          {d.different.length > 0 && (
            <p className="text-muted-foreground">
              Définition différente&nbsp;: <span className="font-mono text-foreground">{d.different.join(', ')}</span>
            </p>
          )}
        </div>
      )}
      {(c.notes?.length ?? 0) > 0 && (
        <div className="space-y-1 text-sm">
          <p className="font-medium">Notes</p>
          <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
            {c.notes?.map((n, i) => <li key={i}>{n}</li>)}
          </ul>
        </div>
      )}
      {c.samples.length > 0 && (
        <div className="space-y-1 lg:col-span-2">
          <p className="text-sm font-medium">
            Exemples{' '}
            <span className="font-normal text-muted-foreground">
              ({formatNumber(c.samples.length)}
              {c.samplesTruncated ? ', tronqués à la limite d’exemples' : ''}) — _id uniquement, jamais les valeurs des documents
            </span>
          </p>
          <div className="max-h-64 overflow-auto rounded-md border bg-card">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-card">
                <tr className="border-b text-left text-muted-foreground">
                  <th className="px-2 py-1.5 font-medium">_id (Extended JSON)</th>
                  <th className="px-2 py-1.5 font-medium">Nature</th>
                  <th className="px-2 py-1.5 font-medium">Chemins des champs</th>
                </tr>
              </thead>
              <tbody>
                {c.samples.map((s, i) => (
                  <tr key={i} className="border-b last:border-0">
                    <td className="max-w-[22rem] truncate px-2 py-1 font-mono" title={s._idEJSON}>{s._idEJSON}</td>
                    <td className="px-2 py-1 whitespace-nowrap">{SAMPLE_KIND[s.kind] ?? s.kind}</td>
                    <td className="px-2 py-1 font-mono break-all">{s.fieldPaths?.length ? s.fieldPaths.join(', ') : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

/** Rapport de comparaison complet (synthèse, notes, tableau). */
export function CompareReportBody({ report }: { report: CompareReport }) {
  const both = report.collections.filter((c) => c.presence === 'both').length;
  const differing = report.collections.filter(
    (c) => c.presence !== 'both' || c.contentEqual === false || c.hash === 'different' || indexStatus(c) === false || c.optionsEqual === false || c.validatorEqual === false || (c.countA !== undefined && c.countA !== c.countB),
  ).length;
  return (
    <div className="space-y-4" data-testid="compare-report">
      <IdenticalVerdict identical={report.identical} summary={report.summary} />
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-4">
        {[
          ['Niveau', LEVEL_TEXT[report.level]?.title ?? report.level],
          ['Collections', formatNumber(report.collections.length)],
          ['Dans les deux', formatNumber(both)],
          ['Avec différences', formatNumber(differing)],
        ].map(([label, value]) => (
          <div key={label} className="bg-card px-4 py-3">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="mt-1 text-lg font-semibold tracking-tight tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {(report.notes?.length ?? 0) > 0 && (
        <ul className="list-disc space-y-0.5 pl-5 text-sm text-muted-foreground">
          {report.notes?.map((n, i) => <li key={i}>{n}</li>)}
        </ul>
      )}
      <CompareCollectionsTable collections={report.collections} />
    </div>
  );
}
