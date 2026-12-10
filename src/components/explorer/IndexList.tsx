import { Badge } from '@/components/ui/badge';
import type { IndexSummary } from '@/server/types';

function keySpec(key: IndexSummary['key']): string {
  return Object.entries(key)
    .map(([field, dir]) => `${field}: ${typeof dir === 'string' ? `"${dir}"` : dir}`)
    .join(', ');
}

/** Liste des index d'une collection, avec leurs propriétés réelles. */
export function IndexList({ indexes }: { indexes: IndexSummary[] }) {
  if (indexes.length === 0) {
    return <p className="text-sm text-muted-foreground">Aucun index communiqué pour cette collection.</p>;
  }
  return (
    <ul className="divide-y rounded-md border">
      {indexes.map((ix) => (
        <li key={ix.name} className="space-y-1.5 px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-[13px] font-medium">{ix.name}</span>
            {ix.unique && <Badge variant="default">unique</Badge>}
            {ix.sparse && <Badge variant="secondary">épars</Badge>}
            {ix.hidden && <Badge variant="secondary">masqué</Badge>}
            {typeof ix.expireAfterSeconds === 'number' && <Badge variant="secondary">TTL {ix.expireAfterSeconds}&nbsp;s</Badge>}
            {ix.partialFilterExpression && <Badge variant="secondary">partiel</Badge>}
            {ix.collation && <Badge variant="secondary">collation</Badge>}
          </div>
          <p className="font-mono text-xs break-all text-muted-foreground">{`{ ${keySpec(ix.key)} }`}</p>
          {ix.partialFilterExpression && (
            <p className="font-mono text-xs break-all text-muted-foreground">filtre&nbsp;: {JSON.stringify(ix.partialFilterExpression)}</p>
          )}
          {Object.keys(ix.options).length > 0 && (
            <p className="font-mono text-xs break-all text-muted-foreground">options&nbsp;: {JSON.stringify(ix.options)}</p>
          )}
        </li>
      ))}
    </ul>
  );
}
