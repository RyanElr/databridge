'use client';

import { Eye, FileJson, ShieldCheck, Table2, Timer } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatBytes, formatNumber } from '@/lib/client/format';
import { collectionTypeLabel } from '@/lib/client/operationModel';
import type { CollectionSummary } from '@/server/types';

const TYPE_ICON = { collection: Table2, view: Eye, timeseries: Timer } as const;

function optionBadges(c: CollectionSummary): string[] {
  const o = c.options;
  const out: string[] = [];
  if (o.capped === true) out.push('plafonnée');
  if (o.clusteredIndex) out.push('clusterisée');
  if (o.collation) out.push('collation');
  if (o.changeStreamPreAndPostImages) out.push('images avant/après');
  return out;
}

/** Tableau des collections : nombres et tailles réels, `—` quand une valeur n'est pas communiquée. */
export function CollectionTable({ collections, onSelect }: { collections: CollectionSummary[]; onSelect: (c: CollectionSummary) => void }) {
  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Collection</TableHead>
            <TableHead className="text-right">Documents</TableHead>
            <TableHead className="text-right">Taille des données</TableHead>
            <TableHead className="hidden text-right lg:table-cell">Stockage</TableHead>
            <TableHead className="text-right">Index</TableHead>
            <TableHead className="hidden xl:table-cell">Propriétés</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {collections.map((c) => {
            const Icon = TYPE_ICON[c.type] ?? Table2;
            const badges = optionBadges(c);
            return (
              <TableRow
                key={c.name}
                className="cursor-pointer"
                tabIndex={0}
                onClick={() => onSelect(c)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(c);
                  }
                }}
                aria-label={`Afficher le détail de ${c.name}`}
              >
                <TableCell className="max-w-[18rem]">
                  <div className="flex items-center gap-2">
                    <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="truncate font-mono text-[13px]">{c.name}</span>
                    {c.type !== 'collection' && <Badge variant="secondary">{collectionTypeLabel(c.type)}</Badge>}
                  </div>
                </TableCell>
                <TableCell className="text-right tabular-nums">{formatNumber(c.count)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatBytes(c.dataSize)}</TableCell>
                <TableCell className="hidden text-right tabular-nums text-muted-foreground lg:table-cell">{formatBytes(c.storageSize)}</TableCell>
                <TableCell className="text-right tabular-nums">
                  <span>{c.type === 'view' ? '—' : c.indexes.length}</span>
                  {c.totalIndexSize !== null && c.type !== 'view' && (
                    <span className="ml-1.5 text-xs text-muted-foreground">{formatBytes(c.totalIndexSize)}</span>
                  )}
                </TableCell>
                <TableCell className="hidden xl:table-cell">
                  <div className="flex flex-wrap gap-1">
                    {c.validator && (
                      <Badge variant="outline">
                        <ShieldCheck aria-hidden /> validateur
                      </Badge>
                    )}
                    {badges.map((b) => (
                      <Badge key={b} variant="outline">
                        {b}
                      </Badge>
                    ))}
                    {!c.validator && badges.length === 0 && (
                      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                        <FileJson className="size-3" aria-hidden /> par défaut
                      </span>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
