'use client';

import { useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { errorMessage } from '@/lib/client/api';
import { downloadReport, REPORT_FORMATS, type ReportFormat } from '@/lib/client/transfer';

/** Export d'un rapport enregistré en JSON, Markdown ou CSV (fichier généré par le serveur). */
export function ExportReportMenu({
  reportId,
  label = 'Exporter le rapport',
  size = 'sm',
}: {
  reportId: string;
  label?: string;
  size?: 'sm' | 'default';
}) {
  const [pending, setPending] = useState<ReportFormat | null>(null);

  const run = async (format: ReportFormat) => {
    if (pending) return;
    setPending(format);
    try {
      const name = await downloadReport(reportId, format);
      toast.success('Rapport exporté', { description: name });
    } catch (err) {
      toast.error('Échec de l’export', { description: errorMessage(err) });
    } finally {
      setPending(null);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size={size} disabled={pending !== null} data-testid="export-report">
          {pending ? <Loader2 className="animate-spin" /> : <Download />}
          {label}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Format</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {REPORT_FORMATS.map((f) => (
          <DropdownMenuItem key={f.value} onSelect={() => void run(f.value)} data-format={f.value}>
            {f.label}
            <span className="ml-auto font-mono text-xs text-muted-foreground">.{f.value}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
