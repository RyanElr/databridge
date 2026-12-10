'use client';

import Link from 'next/link';
import { TriangleAlert } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useApiQuery } from '@/lib/client/hooks';
import type { ToolsPayload } from '@/lib/system';

/**
 * Bandeau affiché uniquement quand la détection RÉELLE signale un outil absent,
 * obsolète ou en erreur. Détection indisponible ou en cours : rien n'est affiché.
 */
export function ToolsMissingBanner({ className }: { className?: string }) {
  const { data } = useApiQuery<ToolsPayload>('/api/system/tools');
  if (!data || data.detection !== 'available') return null;
  const problems = data.tools.filter((t) => t.status === 'missing' || t.status === 'outdated' || t.status === 'error');
  if (problems.length === 0) return null;

  const names = problems.map((t) => t.name).join(' et ');
  const many = problems.length > 1;
  const outdated = problems.every((t) => t.status === 'outdated');
  return (
    <Alert variant="warning" className={className} data-testid="tools-missing-banner">
      <TriangleAlert />
      <AlertTitle>
        {outdated
          ? `${names} ${many ? 'sont obsolètes' : 'est obsolète'}`
          : `${names} ${many ? 'ne sont pas disponibles' : 'n’est pas disponible'}`}
      </AlertTitle>
      <AlertDescription>
        <p>
          Les MongoDB Database Tools {data.minVersion} ou plus récents sont nécessaires aux migrations, sauvegardes et restaurations.
        </p>
        <Button asChild variant="outline" size="sm" className="mt-1">
          <Link href="/settings#tools">Ouvrir les réglages des outils</Link>
        </Button>
      </AlertDescription>
    </Alert>
  );
}
