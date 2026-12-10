import { CheckCircle2, TriangleAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { formatBytes, formatNumber } from '@/lib/client/format';
import type { ArchiveInspectionDTO } from '@/lib/client/operations';

/** Résultat réel de l'inspection d'une archive : bases, collections, documents, problèmes. */
export function InspectionSummary({ inspection }: { inspection: ArchiveInspectionDTO }) {
  return (
    <div className="space-y-3" data-testid="inspection-summary" data-ok={String(inspection.ok)}>
      <p className={`flex items-center gap-2 text-sm ${inspection.ok ? 'text-success' : 'text-destructive'}`}>
        {inspection.ok ? <CheckCircle2 className="size-4" aria-hidden /> : <TriangleAlert className="size-4" aria-hidden />}
        {inspection.ok ? 'La structure de l’archive est valide.' : 'L’archive présente des problèmes.'}
      </p>
      {inspection.problems.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-5 text-sm text-destructive">
          {inspection.problems.map((p, i) => (
            <li key={i}>{p}</li>
          ))}
        </ul>
      )}
      <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-5">
        <div className="min-w-0 sm:col-span-2">
          <dt className="text-xs text-muted-foreground">Bases</dt>
          <dd className="truncate font-mono text-[13px]" title={inspection.databases.join(', ')}>
            {inspection.databases.join(', ') || '—'}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Documents</dt>
          <dd className="tabular-nums">{formatNumber(inspection.totalDocuments)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Taille BSON</dt>
          <dd className="tabular-nums">{formatBytes(inspection.totalBsonBytes)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Serveur / outils</dt>
          <dd className="break-words tabular-nums">
            {inspection.serverVersion ?? '—'} / {inspection.toolVersion ?? '—'}
          </dd>
        </div>
      </dl>
      {inspection.namespaces.length > 0 && (
        <div className="max-h-52 overflow-auto rounded-md border">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-card">
              <tr className="border-b text-left text-muted-foreground">
                <th className="px-2 py-1.5 font-medium">Espace de noms</th>
                <th className="px-2 py-1.5 text-right font-medium">Documents</th>
                <th className="px-2 py-1.5 text-right font-medium">Taille</th>
                <th className="px-2 py-1.5 text-right font-medium">Index</th>
                <th className="px-2 py-1.5 text-right font-medium">État</th>
              </tr>
            </thead>
            <tbody>
              {inspection.namespaces.map((n) => (
                <tr key={`${n.db}.${n.collection}`} className="border-b last:border-0">
                  <td className="max-w-[14rem] truncate px-2 py-1 font-mono">
                    {n.db}.{n.collection}
                  </td>
                  <td className="px-2 py-1 text-right tabular-nums">{formatNumber(n.documents)}</td>
                  <td className="px-2 py-1 text-right tabular-nums">{formatBytes(n.bsonBytes)}</td>
                  <td className="px-2 py-1 text-right tabular-nums">{n.indexes.length}</td>
                  <td className="px-2 py-1 text-right">
                    {n.complete && n.crc !== 'mismatch' ? (
                      <Badge variant="success">complète</Badge>
                    ) : (
                      <Badge variant="destructive">{!n.complete ? 'incomplète' : 'CRC différent'}</Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
